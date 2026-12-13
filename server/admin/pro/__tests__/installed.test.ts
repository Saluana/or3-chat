import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { encodeReleaseMetadata } from '~~/shared/plugins/acquisition/release-metadata';
import { installedProVersions } from '../installed';

const digest = 'sha256-' + 'a'.repeat(64);
const release = {
    pluginId: 'or3.notes',
    version: '1.0.0',
    releaseId: 'rel_1',
    packageTreeSha256: digest,
    authoritySha256: digest,
};
const mocks = vi.hoisted(() => ({ list: vi.fn(), readPointer: vi.fn() }));
vi.mock('../../plugins/site-policy', () => ({
    SitePluginPolicyStore: class {
        list = mocks.list;
    },
}));
vi.mock('../../plugins/package-pointer-store', () => ({
    PluginPackagePointerStore: class {
        readPointer = mocks.readPointer;
    },
}));
let root: string;
afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
});
it('matches active private versions to the local envelope and refuses stale evidence', async () => {
    root = await mkdtemp(join(tmpdir(), 'pro-compatibility-'));
    const siteId = 'site_' + 'a'.repeat(32);
    const acquisitionId = 'pa_' + 'b'.repeat(32);
    const directory = join(root, '.pro-evidence', acquisitionId);
    await mkdir(directory, { recursive: true });
    const policy = {
        pluginId: release.pluginId,
        catalogVisible: false,
        approvedRelease: { ...release, distribution: 'site-pro' },
    };
    mocks.list.mockResolvedValue([policy, { pluginId: 'public', approvedRelease: release }]);
    mocks.readPointer.mockResolvedValue({ current: { packageDigest: digest } });
    const envelopeDigest = createHash('sha256').update(encodeReleaseMetadata(release)).digest('hex');
    const receipt = {
        payload: {
            siteId,
            acquisitionId,
            schema: 'or3-site-acquisition-v1',
            issuer: 'https://registry.example',
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            version: release.version,
            artifactDigest: digest,
            sourceDigest: digest,
            envelopeDigest,
            acquiredAt: '2025-01-01T00:00:00Z',
        },
        algorithm: 'ed25519',
        keyId: 'key',
        signature: 'a'.repeat(86),
    };
    const save = (document: unknown) =>
        writeFile(join(directory, 'evidence.json'), JSON.stringify({ release: document, receipt }));
    await save({ ...release, signature: {} });
    expect(await installedProVersions(siteId, root)).toEqual([
        {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            version: release.version,
            envelopeDigest,
        },
    ]);
    expect(await installedProVersions('other', root)).toMatchObject([{ envelopeDigest: null }]);
    await save({ ...release, license: 'different' });
    expect(await installedProVersions(siteId, root)).toMatchObject([{ envelopeDigest: null }]);
    mocks.readPointer.mockResolvedValue({
        current: { packageDigest: 'another' },
    });
    expect(await installedProVersions(siteId, root)).toEqual([]);
});
