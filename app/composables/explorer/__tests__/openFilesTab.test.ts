import { expect, it, vi } from 'vitest';
import { openFilesTab } from '../useExplorerReveal';
import type { PaletteHostContext } from '~/core/search/command-palette/types';

const tabs = vi.hoisted(() => vi.fn());
vi.mock('~/core/search/command-palette/sources/workspace-tab-source', () => ({
    getOpenWorkspaceTabs: tabs,
}));

it('dispatches Files immediately and reuses only a generic Files tab', async () => {
    const openPaneApp = vi.fn().mockResolvedValue({ ok: true });
    const openWorkspaceTab = vi.fn().mockResolvedValue({ ok: true });
    const host = { openPaneApp, openWorkspaceTab } as unknown as PaletteHostContext;
    const resource = { kind: 'app', appId: 'or3-files' };
    tabs.mockReturnValue([{ id: 'preview', resource: { ...resource, recordId: 'doc' } }]);
    const first = openFilesTab(host);
    expect(openPaneApp).toHaveBeenCalledWith('or3-files', undefined, 'active');
    await first;
    tabs.mockReturnValue([{ id: 'files', resource }]);
    const second = openFilesTab(host);
    expect(openWorkspaceTab).toHaveBeenCalledWith('files');
    await second;
    expect(openPaneApp).toHaveBeenCalledOnce();
});
