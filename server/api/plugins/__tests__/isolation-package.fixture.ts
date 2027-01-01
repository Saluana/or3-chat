import { vi } from 'vitest';
import { DIGEST, grants } from './isolation-request.fixture';

// Only mint and dispatch consult the live package. Teardown needs just the handle.
const livePackage = vi.hoisted(() => ({
    installed: vi.fn(),
    enabled: vi.fn(),
    review: vi.fn(),
    access: vi.fn(),
    resolve: vi.fn(),
    candidate: vi.fn(),
    manifest: vi.fn(),
}));

vi.mock('../../../admin/extensions/extension-manager', () => ({
    listInstalledExtensions: livePackage.installed,
}));
vi.mock('../../../admin/plugins/workspace-plugin-store', () => ({
    getEnabledPlugins: livePackage.enabled,
    getPluginGrantReview: livePackage.review,
}));
vi.mock('../../../admin/extensions/paths', () => ({ EXTENSIONS_BASE_DIR: '/extensions' }));
vi.mock('../../../utils/plugins/access/require-plugin-access', () => ({
    checkPluginAccess: livePackage.access,
}));
vi.mock('../../../utils/plugins/setup/discovery', () => ({
    resolvePluginPackage: livePackage.resolve,
}));
vi.mock('../../../admin/plugins/package-operation-support', () => ({
    packageGrantCandidate: livePackage.candidate,
    readPackageManifest: livePackage.manifest,
}));

export function resetLivePackage() {
    for (const mock of Object.values(livePackage)) mock.mockReset();
    livePackage.installed.mockResolvedValue([
        { kind: 'plugin', id: 'example.plugin', path: '/extensions/example' },
    ]);
    livePackage.enabled.mockResolvedValue(['example.plugin']);
    livePackage.access.mockResolvedValue({ decision: { allowed: true, reasons: [] } });
    livePackage.resolve.mockResolvedValue({
        pluginId: 'example.plugin',
        path: '/extensions/example',
        source: 'package',
        digest: DIGEST,
    });
    livePackage.manifest.mockResolvedValue({ kind: 'plugin', id: 'example.plugin', access: undefined });
    livePackage.candidate.mockResolvedValue({
        requestedGrants: ['network.http'],
        releaseId: null,
        packageDigest: DIGEST,
        authoritySha256: null,
        authority: null,
    });
    livePackage.review.mockResolvedValue(grants(['network.http']));
}

export { livePackage };
