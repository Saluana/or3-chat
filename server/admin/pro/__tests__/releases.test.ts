import { createHash, createPrivateKey, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { writeDeterministicPackageZip } from '@or3/plugin-sdk/package-archive';
import { encodeReleaseMetadata } from '~~/shared/plugins/acquisition/release-metadata';
import {
    cleanupRoots,
    fakeRegistryTransport,
    jsonResponse,
    makeKey,
    ORIGIN,
    releaseFixture,
    tempRoot,
} from '../../../utils/plugins/acquisition/__tests__/fixtures';
import { signReleaseMetadataForTest } from '../../../utils/plugins/acquisition/release-verify';
import { verifyPackageTree } from '../../plugins/package-tree';
import { createProStore, digest } from '../store';
import { acquire, proPage, siteAccessFor } from '../releases';
import { changeOffer } from '../../../shop/admin';
import { installedRelease } from '../../../shop/release';
import { verifyProBackup } from '../verify-backup';
import { readOffer, saveOfferWithinOperation } from '../../../shop/offers';
import { FREE_TO_USERS_LICENSE } from '~~/shared/shop/license';
import { reviewMarketplacePlugin } from '../../../shop/marketplace';
import { PluginAcquisitionService } from '../../../utils/plugins/acquisition/acquisition-service';
import { PluginAcquisitionOperationStore } from '../../../utils/plugins/acquisition/operation-store';
import { acquisitionConfig } from '../../../utils/plugins/acquisition/config';
import { registryClientFor } from '../../../utils/plugins/acquisition/route-support';
import { pluginPackageServices } from '../../plugins/package-operation-support';
import { PluginPackageRouteCatalog } from '../../plugins/package-route-catalog';
import { OR3_PLUGIN_V2_HOST_CAPABILITIES } from '../../plugins/v2-host-capabilities';
import { setPluginGrantReview } from '../../plugins/workspace-plugin-store';
import { SitePluginPolicyStore } from '../../plugins/site-policy';
import { verifiedReleaseForSite, isSiteReleaseStillApproved } from '../../plugins/site-policy-service';
import { rolloutCandidateFor } from '../../plugins/rollout-route-support';

const mocks = vi.hoisted(() => ({
    root: '',
    auth: vi.fn(),
    config: vi.fn(),
    body: vi.fn(),
    registry: vi.fn(),
    query: vi.fn(),
}));
vi.mock('../../extensions/paths', async (original) => ({
    ...(await original<typeof import('../../extensions/paths')>()),
    get EXTENSIONS_BASE_DIR() {
        return mocks.root;
    },
}));
vi.mock('../../api', () => ({ requireAdminApiContext: mocks.auth }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({}) }));
vi.mock('../../library/config', () => ({
    resolveLibraryLinkConfig: mocks.config,
}));
vi.mock('../../../cloud/access', () => ({ personalPlanReader: () => null }));
vi.mock('../../../utils/security/limited-json-body', () => ({
    readLimitedJsonBody: mocks.body,
}));
vi.mock('../../../utils/plugins/acquisition/config', async (original) => ({
    ...(await original<typeof import('../../../utils/plugins/acquisition/config')>()),
    acquisitionConfig: mocks.registry,
}));
vi.mock('h3', async (original) => ({
    ...(await original<typeof import('h3')>()),
    getQuery: mocks.query,
    setResponseHeader: vi.fn(),
    setResponseStatus: vi.fn(),
}));

const event = { path: '/api/admin/pro', method: 'GET' } as H3Event;
const post = { ...event, method: 'POST' } as H3Event;
const token = 'pro_' + 'c'.repeat(64);
const siteId = 'site_' + '1'.repeat(32);
const acquisitionId = 'pa_' + '2'.repeat(32);
const link = {
    siteId,
    role: 'production' as const,
    label: 'Site',
    linkExpiresAt: '2035-01-01T00:00:00.000Z',
};

afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await cleanupRoots();
});

async function setup() {
    const root = (mocks.root = tempRoot());
    const config = {
        directory: root,
        registryOrigin: ORIGIN,
        secret: 'host-secret',
        instanceId: 'host',
    };
    vi.stubEnv('OR3_ADMIN_DATA_DIR', root);
    vi.stubEnv('OR3_MARKETPLACE_REGISTRY_ORIGIN', ORIGIN);
    mocks.config.mockResolvedValue(config);
    const store = createProStore(config);
    const prior = await store.write(digest(''), { active: { link, token } });
    const rotate = () =>
        store.write(prior.revision, {
            active: { link, token: 'pro_' + 'f'.repeat(64) },
        });
    const fixture = await releaseFixture({ version: '1.0.0' });
    const { treePath, key, privateKeyBase64, version, releaseId } = fixture;
    const file = join(treePath, 'or3.manifest.json');
    const manifest = {
        ...JSON.parse(await readFile(file, 'utf8')),
        license: 'MIT',
    };
    await writeFile(file, JSON.stringify(manifest));
    await writeFile(join(treePath, 'LICENSE'), 'Actual package license');
    const tree = await verifyPackageTree(treePath);
    const bytes = await writeDeterministicPackageZip(treePath);
    const release = await signReleaseMetadataForTest({
        document: {
            ...fixture.signed,
            publisherNamespace: 'or3',
            requestedGrants: manifest.requestedGrants,
            manifestSha256: tree.manifestDigest,
            packageTreeSha256: tree.digest,
            archiveSha256: `sha256-${createHash('sha256').update(bytes).digest('hex')}`,
        },
        keyId: key.keyId,
        privateKeyBase64,
    });
    const { signature: _signature, ...unsigned } = release;
    const acquiredAt = new Date().toISOString();
    const payload = {
        schema: 'or3-site-acquisition-v1',
        issuer: ORIGIN,
        siteId,
        acquisitionId,
        releaseId,
        pluginId: 'alpha',
        version,
        acquiredAt,
        artifactDigest: release.archiveSha256,
        sourceDigest: release.sourceSha256,
        envelopeDigest: createHash('sha256').update(encodeReleaseMetadata(unsigned)).digest('hex'),
    };
    const signer = await makeKey('receipt');
    const receipt = {
        payload,
        algorithm: 'ed25519',
        keyId: signer.key.keyId,
        signature: sign(
            null,
            Buffer.concat([Buffer.from('or3-site-acquisition-v1\n'), encodeReleaseMetadata(payload)]),
            createPrivateKey({
                key: Buffer.from(signer.privateKeyBase64, 'base64'),
                format: 'der',
                type: 'pkcs8',
            })
        ).toString('base64url'),
    };
    const receiptKey = {
        keyId: receipt.keyId,
        publicKeyJwk: signer.key.publicJwk,
        algorithm: 'ed25519',
        createdAt: release.publishedAt,
        status: 'active',
        retiredAt: null,
    };
    const trust = [receiptKey];
    const status = {
        ...link,
        purchase: { state: 'owned', support: 'ended', includedBefore: acquiredAt },
    };
    const item = {
        releaseId,
        pluginId: 'alpha',
        version,
        publishedAt: release.publishedAt,
        acquisitionId: null,
        reason: 'publication',
        available: true,
    };
    const options = {
        registryOrigin: ORIGIN,
        installEnabled: true,
        releaseKeys: [key],
        supportedProfiles: [release.profile],
        supportedTrustModes: ['isolated-client'],
        hostOr3Version: '0.3.0',
        hostPluginApiVersion: '2.0.0',
        maxArtifactBytes: 8 * 1024 * 1024,
        reserveBytes: 1,
    };
    mocks.registry.mockReturnValue(options);
    const checkpoint = fakeRegistryTransport({ fixture });
    const calls: string[] = [];
    const response = { status: 200, bytes, checkpoint };
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit) => {
            calls.push(url);
            expect(init.redirect).toBe('error');
            const auth = new Headers(init.headers).get('authorization');
            if (url.includes('/catalog/trust/')) {
                expect(auth).toBeNull();
                if (url.endsWith('/receipt-keys')) return jsonResponse({ keys: trust });
                if (url.endsWith('/checkpoint')) return response.checkpoint(url, init);
            }
            expect(auth).toEqual('Bearer ' + token);
            const base = ORIGIN + '/api/v1/pro/host/';
            if (url === base + 'releases?limit=1')
                return jsonResponse({ status, releases: [item], nextCursor: 'abc' });
            if (url === base + 'acquisitions?cursor=abc')
                return jsonResponse({
                    status,
                    acquisitions: [{ ...item, acquiredAt, acquisitionId }],
                    nextCursor: null,
                });
            if (url === base + 'acquisitions') {
                expect(init.method).toBe('POST');
                expect(JSON.parse(String(init.body))).toEqual({ releaseId });
                return jsonResponse({ receipt, release });
            }
            if (url === base + 'acquisitions/' + acquisitionId) return jsonResponse({ receipt, release });
            if (url === base + 'acquisitions/' + acquisitionId + '/artifact')
                return new Response(new Uint8Array(response.bytes), {
                    status: response.status,
                });
            throw new Error('Unexpected public or Library lookup');
        })
    );
    mocks.query.mockReturnValue({ limit: '1' });
    const page = await proPage(event, 'releases');
    if ('error' in page) throw Error(page.error.code);
    const query = {
        kind: 'site-pro' as const,
        version,
        siteId,
        linkRevision: page.linkRevision,
        releaseId,
        acquisitionId,
    };
    mocks.body.mockResolvedValue({
        siteId,
        linkRevision: page.linkRevision,
        releaseId,
    });
    const inspect = () => reviewMarketplacePlugin('alpha', version, { query, event });
    return {
        root,
        fixture,
        rotate,
        calls,
        page,
        query,
        inspect,
        receiptKey,
        trust,
        receipt,
        release,
        response,
        options,
    };
}

describe('site acquisition through the signed registry and immutable package store', () => {
    it('browses without acquisition and binds explicit POST and saved review to the same site', async () => {
        const { page, query, calls, inspect, rotate } = await setup();
        expect(page.releases[0]?.acquisitionId).toBeNull();
        mocks.query.mockReturnValue({ cursor: 'abc' });
        expect(await proPage(event, 'acquisitions')).toMatchObject({
            acquisitions: [{ acquisitionId }],
        });
        expect(calls).toHaveLength(2);
        expect(await acquire(post)).toMatchObject({
            acquisitionId,
            siteId,
            releaseId: query.releaseId,
        });
        expect(mocks.auth).toHaveBeenCalledWith(post, {
            ownerOnly: true,
            superAdminOnly: true,
            mutation: true,
        });
        const review = await inspect();
        expect(review).toMatchObject({
            license: { expression: 'MIT', text: 'Actual package license' },
            permissions: ['network.http'],
            access: { siteId, acquisitionId },
        });
        expect(JSON.stringify(review)).not.toContain(token);
        const forged = { ...review.access!, reviewProof: '0'.repeat(64) };
        expect(await siteAccessFor(post).resolve(forged, 'alpha', query.version)).toMatchObject({
            ok: false,
        });
        await rotate();
        expect(await siteAccessFor(post).resolve(review.access!, 'alpha', query.version)).toMatchObject({
            ok: false,
        });
        expect(await acquire(post)).toMatchObject({
            error: { code: 'pro-link-changed' },
        });
        expect(calls.filter((url) => url.endsWith('/acquisitions'))).toHaveLength(1);
    });

    it('verifies an offline review with independent roots and rejects substitutions and corrupt bytes', async () => {
        const { inspect, root, receiptKey, release, options, calls, receipt } = await setup();
        const review = await inspect();
        const before = calls.length;
        const directory = tempRoot();
        const source = join(root, '.pro-evidence', acquisitionId);
        expect((await readdir(source)).sort()).toEqual(['evidence.json', 'package.zip']);
        await cp(source, directory, { recursive: true });
        const evidence = join(directory, 'evidence.json');
        const raw = await readFile(evidence, 'utf8');
        expect(JSON.parse(raw)).toEqual({ receipt, release });
        for (const secret of [token, 'host-secret', review.access!.reviewProof, review.access!.linkRevision, receiptKey.publicKeyJwk.x])
            expect(raw).not.toContain(secret);
        const receiptKeyFile = join(tempRoot(), 'keys.json');
        await writeFile(receiptKeyFile, JSON.stringify({ keys: [receiptKey] }));
        const input = { directory, receiptKeyFile, siteId, acquisitionId, releaseId: release.releaseId, config: options };
        await expect(verifyProBackup(input)).resolves.toMatchObject({ pluginId: 'alpha', version: release.version });
        for (const status of ['active', 'retired']) {
            const retiredAt = status === 'retired' ? new Date(Date.parse(receipt.payload.acquiredAt) + 1).toISOString() : null;
            const keys = [{ ...receiptKey, status, retiredAt }, compromisedAlias(receiptKey)];
            await writeFile(receiptKeyFile, JSON.stringify({ keys }));
            await expect(verifyProBackup(input)).rejects.toThrow('Untrusted Pro acquisition');
        }
        await writeFile(receiptKeyFile, JSON.stringify({ keys: [receiptKey] }));
        for (const patch of [
            { siteId: 'site_' + 'a'.repeat(32) },
            { acquisitionId: 'pa_' + 'e'.repeat(32) },
            { releaseId: 'rel_other' },
            { config: { ...options, registryOrigin: 'https://other.example' } },
            { config: { ...options, releaseKeys: [] } },
            { installedRoot: tempRoot() },
        ]) await expect(verifyProBackup({ ...input, ...patch })).rejects.toThrow();
        await writeFile(receiptKeyFile, JSON.stringify({ keys: [{ ...receiptKey, status: 'compromised' }] }));
        await expect(verifyProBackup(input)).rejects.toThrow();
        await writeFile(receiptKeyFile, JSON.stringify({ keys: [receiptKey] }));
        for (const changed of [
            { receipt: { ...receipt, signature: 'a'.repeat(86) }, release },
            { receipt, release: { ...release, signature: { ...release.signature, value: 'invalid' } } },
            { receipt, release: { ...release, version: '2.0.0' } },
        ]) {
            await writeFile(evidence, JSON.stringify(changed));
            await expect(verifyProBackup(input)).rejects.toThrow();
        }
        await writeFile(evidence, raw);
        await writeFile(join(directory, 'package.zip'), 'changed');
        await expect(verifyProBackup(input)).rejects.toThrow('archive digest');
        expect(calls).toHaveLength(before);
    });

    it('rejects untrusted selectors before any additional request and never turns a read into a claim', async () => {
        const { calls, query } = await setup();
        mocks.query.mockReturnValue({ siteId });
        expect(await proPage(event, 'releases')).toMatchObject({ error: { code: 'pro-invalid-input' } });
        mocks.body.mockResolvedValue({ ...query, token });
        expect(await acquire(post)).toMatchObject({ error: { code: 'pro-invalid-input' } });
        await expect(reviewMarketplacePlugin('alpha', query.version, {
            event, query: { ...query, acquisitionId: '' },
        })).rejects.toThrow();
        expect(calls).toHaveLength(1);
    });

    it('rejects wrong scope, tampering, compromised keys, unsafe checkpoints and oversized artifacts', async () => {
        const { inspect, receiptKey, receipt, release, response, options, fixture, calls } = await setup();
        const original = structuredClone(receipt);
        for (const patch of [
            { siteId: 'site_' + 'e'.repeat(32) },
            { issuer: 'https://other.example' },
            { acquisitionId: 'pa_' + 'f'.repeat(32) },
            { schema: 'personal' },
            { sourceDigest: 'sha256-' + '0'.repeat(64) },
        ]) {
            Object.assign(receipt.payload, original.payload, patch);
            await expect(inspect()).rejects.toThrow();
        }
        receipt.payload = structuredClone(original.payload);
        receipt.signature = 'a'.repeat(86);
        await expect(inspect()).rejects.toThrow();
        receipt.signature = original.signature;
        receiptKey.status = 'compromised';
        await expect(inspect()).rejects.toThrow();
        receiptKey.status = 'active';
        const signature = release.signature!.value;
        Object.assign(release.signature!, { value: 'invalid' });
        await expect(inspect()).rejects.toThrow();
        Object.assign(release.signature!, { value: signature });
        const good = response.checkpoint;
        response.checkpoint = fakeRegistryTransport({
            fixture,
            checkpointResponse: {},
        });
        await expect(inspect()).rejects.toThrow();
        expect(calls.some((url) => url.endsWith('/artifact'))).toBe(false);
        response.checkpoint = good;
        options.maxArtifactBytes = 1;
        await expect(inspect()).rejects.toMatchObject({
            data: { code: 'download-over-limit' },
        });
    });
});

describe('protected promotion', () => {
    it.each([false, true])(
        'resumes from disk and checks rotation at commit (rotate=%s)',
        async (rotateAtCommit) => {
            const { inspect, release, root, rotate, calls, response, receiptKey, options } = await setup();
            const review = await inspect();
            // Installation must independently retain evidence even if the review copy is gone.
            await unlink(join(root, '.pro-evidence', acquisitionId, 'evidence.json'));
            await unlink(join(root, '.pro-evidence', acquisitionId, 'package.zip'));
            const policy = new SitePluginPolicyStore();
            await policy.save(
                'alpha',
                0,
                {
                    catalogVisible: true,
                    futureDefault: null,
                    approvedRelease: await verifiedReleaseForSite('alpha', release.version, release),
                },
                'owner'
            );
            const values = new Map<string, string>();
            const services = pluginPackageServices(
                {
                    async get(ws, key) {
                        return values.get(ws + key) ?? null;
                    },
                    async set(ws, key, value) {
                        values.set(ws + key, value);
                    },
                },
                root
            );
            await setPluginGrantReview(services.settings, 'ws', 'alpha', {
                candidate: {
                    requestedGrants: review.permissions,
                    packageDigest: review.packageTreeSha256,
                    releaseId: review.releaseId,
                    authoritySha256: review.authoritySha256,
                    authority: null,
                },
                approvedGrants: review.permissions,
            });
            const config = acquisitionConfig();
            const fallback = vi.fn();
            const restart = () =>
                new PluginAcquisitionService({
                    config,
                    services,
                    store: new PluginAcquisitionOperationStore(root),
                    extensionsRoot: root,
                    siteAccess: siteAccessFor(post),
                    registry: registryClientFor(config, 0),
                    resolveCoveredArtifact: fallback,
                    verifySiteApproval: (identity) => isSiteReleaseStillApproved('alpha', identity),
                    listWorkspaceIds: async () => ['ws'],
                    routeCatalog: new PluginPackageRouteCatalog(services.packages, services.pointers),
                    setupPlan: async () => null,
                    clientCanary: async () => ({ status: 'passed' }),
                    hostCapabilities: {
                        ...OR3_PLUGIN_V2_HOST_CAPABILITIES,
                        supportedTrustModes: ['isolated-client'],
                        supportedGrants: ['network.http'],
                        supportedFeatures: [release.profile],
                    },
                });
            const service = restart();
            const start = await service.start({
                pluginId: 'alpha',
                version: review.version,
                workspaceId: 'ws',
                requesterUserId: 'owner',
                instanceId: 'host',
                access: review.access,
                installOnly: true,
                expectedRelease: {
                    releaseId: review.releaseId,
                    packageTreeSha256: review.packageTreeSha256,
                },
            });
            if (!start.ok) throw Error(start.failure.message);
            const id = start.operation.operationId;
            response.status = 503;
            expect((await service.advance(id)).failure?.retryable).toBe(true);
            response.status = 200;
            const resumed = restart();
            expect((await resumed.store.read(id))?.access).toEqual(review.access);
            if (rotateAtCommit) {
                const promote = services.promotion.promote.bind(services.promotion);
                vi.spyOn(services.promotion, 'promote').mockImplementation((input) =>
                    promote({
                        ...input,
                        faultBeforePointerSwap: async () => {
                            await rotate();
                        },
                    })
                );
            }
            const finished = await resumed.retry(id);
            expect(fallback).not.toHaveBeenCalled();
            expect(JSON.stringify(finished)).not.toContain(token);
            expect(calls.every((url) => !url.includes('/metadata') && !url.includes('/library/'))).toBe(true);
            const pointer = await services.pointers.readPointer('alpha');
            if (rotateAtCommit) {
                expect(finished.status).toBe('blocked');
                expect(pointer?.current).toBeNull();
            } else {
                expect(finished.failure).toBeNull();
                expect(finished.status).toBe('completed');
                expect(pointer?.current?.packageDigest).toBe(review.packageTreeSha256);
                await rotate();
                const before = calls.length;
                expect((await rolloutCandidateFor('alpha')).candidate.packageDigest).toBe(
                    review.packageTreeSha256
                );
                const listing = {
                    action: 'list' as const,
                    pluginId: 'alpha',
                    expectedRevision: 0,
                    featured: false,
                    listed: true,
                    releaseId: release.releaseId,
                    packageTreeSha256: review.packageTreeSha256,
                    authoritySha256: review.authoritySha256,
                    licenseExpression: review.license.expression,
                    licenseTextSha256: review.license.textSha256,
                    licenseConfirmed: false,
                    terms: { kind: 'free' as const },
                };
                const { offer } = await changeOffer(post, listing, 'owner');
                expect(offer?.listed).toBe(true);
                expect(offer?.externalCostNote).toBe(review.externalCostNote);
                if (!offer) throw Error('Listing failed');
                await expect(
                    changeOffer(post, { ...listing, expectedRevision: 1, terms: { kind: 'plan' } }, 'owner')
                ).rejects.toMatchObject({ data: { code: 'plan_unavailable' } });
                await expect(
                    saveOfferWithinOperation(
                        'alpha',
                        1,
                        {
                            ...offer,
                            terms: { kind: 'plan' },
                            license: {
                                ...offer.license,
                                expression: FREE_TO_USERS_LICENSE,
                                basis: 'confirmed',
                            },
                        },
                        'owner'
                    )
                ).rejects.toMatchObject({ code: 'offer-invalid' });
                // Rebuild only from the offline package export and local site snapshot.
                const restored = tempRoot();
                const directory = tempRoot();
                await cp(join(root, '.pro-evidence', acquisitionId), directory, { recursive: true });
                for (const name of ['.store', '.active', '.plugin-admin', 'shop'])
                    await cp(join(root, name), join(restored, name), { recursive: true });
                const receiptKeyFile = join(tempRoot(), 'receipt-keys.json');
                await writeFile(receiptKeyFile, JSON.stringify({ keys: [receiptKey] }));
                const output = execFileSync(process.execPath, [
                    '--import', 'tsx', 'scripts/cli/verify-pro-backup.ts',
                    directory, receiptKeyFile, siteId, acquisitionId, release.releaseId, restored,
                ], {
                    encoding: 'utf8',
                    env: {
                        TSX_TSCONFIG_PATH: 'tsconfig.eslint.json',
                        OR3_MARKETPLACE_REGISTRY_ORIGIN: ORIGIN,
                        OR3_MARKETPLACE_RELEASE_KEYS: JSON.stringify(options.releaseKeys),
                    },
                });
                expect(JSON.parse(output)).toMatchObject({ installedChecked: true, packageTreeSha256: review.packageTreeSha256 });
                mocks.root = restored;
                vi.stubEnv('OR3_ADMIN_DATA_DIR', restored);
                expect(await readOffer('alpha')).toEqual(offer);
                expect(await installedRelease('alpha')).toMatchObject({ approved: { releaseId: release.releaseId } });
                mocks.root = root;
                vi.stubEnv('OR3_ADMIN_DATA_DIR', root);
                const verifyRestored = () => verifyProBackup({
                    directory, receiptKeyFile, siteId, acquisitionId, releaseId: release.releaseId,
                    config: options, installedRoot: restored,
                });
                const policyPath = join(restored, '.plugin-admin', 'alpha.json');
                const original = await readFile(policyPath, 'utf8');
                const changed = JSON.parse(original);
                changed.approvedRelease.releaseId = 'rel_other';
                await writeFile(policyPath, JSON.stringify(changed));
                await expect(verifyRestored()).rejects.toThrow('Installed package');
                await writeFile(policyPath, original);
                await writeFile(join(restored, '.active', 'alpha.json'), JSON.stringify({ ...pointer, current: null }));
                await expect(verifyRestored()).rejects.toThrow('Installed package');
                const prior = (await policy.read('alpha'))!;
                const update = {
                    ...prior.approvedRelease,
                    version: '2.0.0',
                    releaseId: 'rel_update',
                    packageTreeSha256: 'sha256-' + '1'.repeat(64),
                };
                await policy.save(
                    'alpha',
                    prior.revision,
                    {
                        catalogVisible: true,
                        approvedRelease: update,
                        futureDefault: null,
                    },
                    'owner'
                );
                expect((await policy.read('alpha', true))?.approvedRelease).toEqual(update);
                expect(await installedRelease('alpha')).toMatchObject({
                    approved: {
                        releaseId: release.releaseId,
                        display: { name: 'Alpha' },
                    },
                });
                expect(calls).toHaveLength(before);
            }
        }
    );
});

function compromisedAlias(key: { publicKeyJwk: { x: string }; createdAt: string }) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const x = key.publicKeyJwk.x;
    const alias = x.slice(0, 42) + alphabet[alphabet.indexOf(x.slice(-1)) + 1];
    expect(Buffer.from(alias, 'base64url')).toEqual(Buffer.from(x, 'base64url'));
    return {
        ...key, status: 'compromised', keyId: 'alias-' + x.slice(0, 10), retiredAt: null,
        algorithm: 'ed25519',
        publicKeyJwk: { x: alias, kid: 'legacy', crv: 'Ed25519' as const, kty: 'OKP' as const },
    };
}

it.each(['direct', 'alias'])('binds review and offline evidence to the replacement at its own signing time (%s)', async mode => {
    const { receipt, receiptKey, trust, root, release, options, inspect } = await setup();
    const prior = await inspect();
    if (mode === 'direct') receiptKey.status = 'compromised';
    else trust.push(compromisedAlias(receiptKey));
    await expect(inspect()).rejects.toThrow();
    const signer = await makeKey('new-receipt');
    const replacedAt = new Date(Date.parse(receipt.payload.acquiredAt) + 1000).toISOString();
    const key = {
        ...receiptKey,
        status: 'active',
        keyId: signer.key.keyId,
        publicKeyJwk: signer.key.publicJwk,
        createdAt: replacedAt,
    };
    trust.push(key);
    const payload = {
        schema: 'or3-site-replacement-v1',
        original: structuredClone(receipt.payload),
        originalKeyId: receipt.keyId,
        originalReceiptSha256: 'sha256-' + createHash('sha256').update(encodeReleaseMetadata(receipt)).digest('hex'),
        replacementKeyId: key.keyId,
        replacedAt,
    };
    const attest = (value = payload) => ({
        payload: value,
        algorithm: 'ed25519',
        keyId: key.keyId,
        signature: sign(
            null,
            Buffer.concat([Buffer.from('or3-site-replacement-v1\n'), encodeReleaseMetadata(value)]),
            createPrivateKey({ key: Buffer.from(signer.privateKeyBase64, 'base64'), format: 'der', type: 'pkcs8' })
        ).toString('base64url'),
    });
    Object.assign(receipt, { replacement: attest() });
    expect(await siteAccessFor(post).resolve(prior.access!, 'alpha', release.version)).toMatchObject({ ok: false });
    const reviewed = await inspect();
    expect(reviewed.access!.reviewProof).not.toBe(prior.access!.reviewProof);
    const directory = join(root, '.pro-evidence', acquisitionId);
    const receiptKeyFile = join(tempRoot(), 'keys.json');
    const input = { directory, receiptKeyFile, siteId, acquisitionId, releaseId: release.releaseId, config: options };
    await writeFile(receiptKeyFile, JSON.stringify({ keys: trust }));
    await expect(verifyProBackup(input)).resolves.toMatchObject({ pluginId: 'alpha' });
    for (const proof of [
        { ...attest(), extra: true },
        { ...attest(), signature: 'a'.repeat(86) },
        attest({ ...payload, originalKeyId: 'another' }),
        attest({ ...payload, replacementKeyId: 'another' }),
        attest({ ...payload, originalReceiptSha256: receipt.payload.sourceDigest }),
        attest({ ...payload, original: { ...payload.original, siteId: 'site_' + 'a'.repeat(32) } }),
        attest({ ...payload, replacedAt: receipt.payload.acquiredAt }),
    ]) {
        Object.assign(receipt, { replacement: proof });
        await expect(inspect()).rejects.toThrow();
    }
    Object.assign(receipt, { replacement: attest() });
    key.status = 'retired';
    Object.assign(key, { retiredAt: new Date(Date.parse(replacedAt) + 1).toISOString() });
    await expect(inspect()).resolves.toMatchObject({ access: reviewed.access });
    trust.push(compromisedAlias(key));
    await writeFile(receiptKeyFile, JSON.stringify({ keys: trust }));
    await expect(verifyProBackup(input)).rejects.toThrow('Untrusted Pro acquisition');
    await expect(inspect()).rejects.toThrow();
    trust.pop();
    Object.assign(key, { retiredAt: replacedAt });
    await expect(inspect()).rejects.toThrow();
    key.status = 'compromised';
    Object.assign(key, { retiredAt: null });
    await writeFile(receiptKeyFile, JSON.stringify({ keys: trust }));
    await expect(verifyProBackup(input)).rejects.toThrow();
    await expect(inspect()).rejects.toThrow();
})
