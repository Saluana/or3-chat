import { expect, it, vi } from 'vitest';
import { useAgentNavigation } from '../useAgentNavigation';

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
