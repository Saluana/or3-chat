import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { useWorkspaceTabs } from '~/composables/core/useWorkspaceTabs';
import { createPaletteHostContext } from '~/core/search/command-palette/host-context';
import type { WorkspaceResource } from '~/core/workspace-tabs/types';
import { AGENT_PANE, useAgentNavigation } from '../useAgentNavigation';

const openPaneApp = vi.hoisted(() => vi.fn());
vi.mock('~/composables/search/useCommandPalette', () => ({ ensurePaletteHostContext: async () => ({ openPaneApp }) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ setActiveSidebarPage: vi.fn() }));

it('asks for the message box only after a button that opens a chat, and only once the chat is there', async () => {
    const { openAgentThread, started } = useAgentNavigation();
    openPaneApp.mockResolvedValue({ ok: true });
    await openAgentThread('from-the-list');
    expect(started.value).toBeUndefined();
    const opening = openAgentThread('from-a-button', true);
    expect(started.value).toBeUndefined();
    await opening;
    expect(started.value).toBe('from-a-button');
    started.value = undefined;
    openPaneApp.mockResolvedValue({ ok: false });
    await openAgentThread('gone', true);
    expect(started.value).toBeUndefined();
});

it('keeps the open document as a tab and returns to the chat’s own tab', async () => {
    let shown: WorkspaceResource | undefined;
    const tabs = useWorkspaceTabs({
        paneLimit: ref(3), isMobile: ref(false), storage: null,
        workspaceId: () => 'workspace', profileId: () => 'standard',
        host: {
            paneIds: () => ['pane'], activePaneId: () => 'pane', focusPane: () => {},
            addPane: () => null, closePane: async () => {},
            bindResourceToPane: async (_, resource) => { shown = resource; },
        },
    });
    const host = createPaletteHostContext({
        openWorkspaceResource: (resource, options) => tabs.openResource(resource, options),
    });
    openPaneApp.mockImplementation(host.openPaneApp);
    const document = { kind: 'document', documentId: 'draft' } as const;
    await tabs.openResource(document);
    const documentTab = tabs.activeTabId.value;
    const { openAgentThread } = useAgentNavigation();

    await openAgentThread('chat-a', true);
    const chatTab = tabs.activeTabId.value;
    expect(shown).toMatchObject({ kind: 'app', appId: AGENT_PANE, recordId: 'chat-a' });
    expect(tabs.tabs.value.map(tab => tab.resource)).toContainEqual(document);
    const count = tabs.tabs.value.length;

    await tabs.activateTab(documentTab);
    expect(shown).toEqual(document);
    await openAgentThread('chat-a', true);
    expect(tabs.activeTabId.value).toBe(chatTab);
    expect(tabs.tabs.value).toHaveLength(count);
});
