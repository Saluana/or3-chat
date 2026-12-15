import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { readMemory, updateMemory } from '../home/widget-memory';
import HomeWidgetToolCard from '../tool-cards/HomeWidgetToolCard.vue';

const workspaceId = 'weather-workspace';
const userId = 'weather-owner';
vi.mock('#imports', () => ({ useToast: () => ({ add: vi.fn() }) }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({
        data: ref({ session: { role: 'owner', workspace: { id: workspaceId }, user: { id: userId } }, workspaceHome: { canEdit: true } }),
        applyWorkspaceHome: vi.fn(),
    }),
}));
vi.mock('~/composables/chat/useWorkspaceChatHomeTheme', () => ({ useWorkspaceChatHomeTheme: () => ({}) }));
vi.mock('../home/GeneratedHomeWidget.vue', () => ({
    default: { name: 'GeneratedHomeWidget', template: '<div><slot name="tools" /></div>' },
}));
afterEach(() => vi.unstubAllGlobals());

it.each([undefined, '', 'Paris'])('publishes a replacement with weather selection %s', async city => {
    const id = crypto.randomUUID();
    const scope = JSON.stringify([userId, workspaceId, id]);
    const block = { id, kind: 'generated', title: 'Weather', fields: [], assetId: crypto.randomUUID() };
    const layout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [block] }] }] };
    const fetch = vi.fn().mockResolvedValue({ canEdit: true, revision: 2, layout });
    vi.stubGlobal('$fetch', fetch);
    await updateMemory(scope + ':weather', { key: 'city', value: 'London' });
    await updateMemory(scope, { key: 'done', value: true });
    const card = { status: 'complete', args: { html: '<div data-weather></div>' },
        result: { workspaceId, revision: 2, replace: true, block: { ...block, assetId: crypto.randomUUID() } } };
    const wrapper = mount(HomeWidgetToolCard, {
        props: { card: card as unknown as ToolCardContext },
        global: { stubs: { UPopover: { template: '<div><slot name="content" /></div>' },
            UButton: { template: '<button><slot /></button>' } } },
    });
    try {
        const widget = wrapper.getComponent({ name: 'GeneratedHomeWidget' });
        widget.vm.$emit('ready', true);
        if (city !== undefined) widget.vm.$emit('city', city);
        await flushPromises();
        await wrapper.get('button.self-end').trigger('click');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
        await flushPromises();
        expect(await readMemory(scope + ':weather')).toEqual(city === '' ? {} : { city: city ?? 'London' });
        expect(await readMemory(scope)).toEqual({ done: true });
    } finally {
        wrapper.unmount();
        await updateMemory(scope, null);
        await updateMemory(scope + ':weather', null);
    }
});
