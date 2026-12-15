import { beforeEach, expect, it, vi } from 'vitest';
import { createEvent } from 'h3';
import handler from '../plugins/[pluginId]/disable.post';

const qa = vi.hoisted(() => ({
    visitor: { canManage: true, workspaceId: 'qa' },
    inLibrary: true,
    toggle: vi.fn(),
    revoke: vi.fn(),
}));
vi.mock('../../../shop/route', () => ({
    shopChange: () => ({ visitor: qa.visitor }),
    shopPluginId: () => 'example.plugin',
}));
vi.mock('../../../shop/service', () => ({ shopPlugin: () => ({ inLibrary: qa.inLibrary }) }));
vi.mock('../../../admin/stores/registry', () => ({ getWorkspaceSettingsStore: () => 'store' }));
vi.mock('../../../admin/plugins/package-store', () => ({
    ImmutablePluginPackageStore: class {
        runPluginOperation(_id: string, run: () => Promise<void>) { return run(); }
    },
}));
vi.mock('../../../admin/plugins/workspace-plugin-store', () => ({ setPluginEnabled: qa.toggle }));
vi.mock('../../../utils/plugins/isolation/activation-registry', () => ({
    revokeHostActivationsForPluginWorkspace: qa.revoke,
}));
beforeEach(() => {
    vi.clearAllMocks();
    qa.visitor.canManage = true;
    qa.inLibrary = true;
});
const run = () => handler(createEvent({} as never, {} as never));
it.each([[false, true], [true, false]])('refuses unauthorized changes (%s, %s)', async (manager, owned) => {
    qa.visitor.canManage = manager;
    qa.inLibrary = owned;
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    expect(qa.toggle).not.toHaveBeenCalled();
    expect(qa.revoke).not.toHaveBeenCalled();
});
it('only disables and revokes the active workspace', async () => {
    await run();
    expect(qa.toggle).toHaveBeenCalledWith('store', 'qa', 'example.plugin', false);
    expect(qa.revoke).toHaveBeenCalledWith('example.plugin', 'qa', 'plugin-disabled');
});
