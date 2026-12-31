import { beforeEach, describe, expect, it, vi } from 'vitest';
import { adminEvent } from './admin-route.fixture';

const approve = vi.fn();
const readPolicy = vi.fn();
const writeEnabled = vi.fn();
const readSelection = vi.fn();
const listExtensions = vi.fn();
vi.mock('../../../../admin/workspace-target', () => ({ assertExpectedAdminWorkspace: () => undefined, resolveAdminWorkspaceTarget: () => 'ws-1' }));
vi.mock('../../../../admin/plugins/workspace-plugin-store', () => ({ setPluginEnabled: (...args: unknown[]) => writeEnabled(...args) }));
vi.mock('../../../../utils/plugins/isolation/activation-registry', () => ({ revokeHostActivationsForPluginWorkspace: () => undefined }));
vi.mock('../../../../admin/plugins/package-store', () => ({ ImmutablePluginPackageStore: class { runPluginOperation(_id: string, action: () => Promise<unknown>) { return action(); } } }));
vi.mock('../../../../admin/plugins/package-pointer-store', () => ({ PluginPackagePointerStore: class {
    readStartupSelection() { return readSelection(); }
} }));
vi.mock('../../../../admin/plugins/package-route-catalog', () => ({ PluginPackageRouteCatalog: class {
    readManifest() { return Promise.resolve({ status: 'ready', manifest: { version: '1.0.0' } }); }
} }));
vi.mock('../../../../admin/plugins/local-admission', () => ({ readLocalAdmission: async () => null }));
vi.mock('../../../../admin/extensions/extension-manager', () => ({ listInstalledExtensions: () => listExtensions() }));
vi.mock('../../../../admin/plugins/site-policy-service', () => ({ approvedSiteRelease: (...args: unknown[]) => approve(...args) }));
vi.mock('../../../../admin/plugins/site-policy', () => ({ SitePluginPolicyStore: class { read() { return readPolicy(); } } }));

async function setEnabled(enabled: boolean) {
    const handler = (await import('../workspace-enable.post')).default;
    return handler(adminEvent({
        admin: { principal: { kind: 'super_admin' } },
        body: { pluginId: 'acme.test', enabled },
    }));
}

describe('workspace plugin enablement', () => {
    beforeEach(() => {
        approve.mockReset();
        readPolicy.mockReset().mockResolvedValue({ catalogVisible: true, revision: 4 });
        writeEnabled.mockReset().mockResolvedValue(['acme.test']);
        readSelection.mockReset().mockResolvedValue({ status: 'ready', selectedSlot: 'current', selected: { packageDigest: `sha256-${'a'.repeat(64)}` } });
        listExtensions.mockReset().mockResolvedValue([]);
    });

    it('distinguishes missing approval from an unavailable verification service', async () => {
        approve.mockResolvedValueOnce(null);
        await expect(setEnabled(true)).rejects.toMatchObject({ statusCode: 409 });
        approve.mockRejectedValueOnce(new Error('registry unreachable'));
        await expect(setEnabled(true)).rejects.toMatchObject({ statusCode: 503 });
        expect(writeEnabled).not.toHaveBeenCalled();
    });

    it('writes only after verifying the exact selected digest and current policy', async () => {
        approve.mockResolvedValue({ revision: 4, approvedRelease: { packageTreeSha256: `sha256-${'a'.repeat(64)}` } });
        await expect(setEnabled(true)).resolves.toMatchObject({ ok: true, enabled: ['acme.test'] });
        expect(writeEnabled).toHaveBeenCalledOnce();
    });

    it('allows disabling a plugin whose selected package cannot start', async () => {
        readSelection.mockResolvedValue({ status: 'blocked', selected: { packageDigest: `sha256-${'a'.repeat(64)}` } });
        await expect(setEnabled(false)).resolves.toMatchObject({ ok: true });
        expect(writeEnabled).toHaveBeenCalledWith({}, 'ws-1', 'acme.test', false);
    });

    it('refuses to enable a candidate-only package or unreadable pointer', async () => {
        readSelection.mockResolvedValueOnce({ status: 'inactive', pointer: { candidate: { packageDigest: `sha256-${'a'.repeat(64)}` } }, selected: null });
        await expect(setEnabled(true)).rejects.toMatchObject({ statusCode: 409 });
        readSelection.mockRejectedValueOnce(new Error('disk read failed'));
        await expect(setEnabled(true)).rejects.toMatchObject({ statusCode: 503 });
        expect(writeEnabled).not.toHaveBeenCalled();
    });

    it('keeps an explicitly installed legacy source plugin enableable', async () => {
        readSelection.mockResolvedValueOnce({ status: 'inactive', pointer: null, selected: null });
        listExtensions.mockResolvedValueOnce([{ kind: 'plugin', id: 'acme.test' }]);
        await expect(setEnabled(true)).resolves.toMatchObject({ ok: true });
        expect(writeEnabled).toHaveBeenCalledOnce();
    });
});
