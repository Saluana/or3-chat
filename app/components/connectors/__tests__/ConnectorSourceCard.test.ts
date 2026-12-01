import { mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import ConnectorSourceCard from '../ConnectorSourceCard.vue';

vi.mock('~/composables/useIcon', () => ({ useIcon: () => ({ value: 'test-icon' }) }));
vi.mock('~/composables/connectors/useConnectors', () => ({
    useConnectors: () => ({ connectors: { value: [{ name: 'Notes', actions: [{ toolName: 'test-search' }] }] } }),
}));
vi.mock('~/utils/chat/tool-registry', () => ({
    useToolRegistry: () => ({ getTool: () => ({ definition: { ui: { label: 'Search notes' } } }) }),
}));

function makeCard(): ToolCardContext {
    return {
        tool: 'test-search', callId: 'call', messageId: 'reply', runtime: 'page',
        status: 'complete', args: null, result: null, state: null, error: null,
        theme: { mode: 'light', tokens: {} }, signal: new AbortController().signal,
        setState: vi.fn(), send: vi.fn(), openLink: vi.fn(async () => ({ ok: true as const, value: undefined })), onUpdate: vi.fn(),
    };
}

it('keeps an activity row for a saved structured result with no source or excerpt', () => {
    const wrapper = mount(ConnectorSourceCard, {
        props: { card: makeCard(), saved: JSON.stringify({ text: '{"results":[]}' }), unavailable: false },
        global: { stubs: { UIcon: true } },
    });
    expect(wrapper.text()).toBe('Searched Notes');
    expect(wrapper.find('details').exists()).toBe(false);
});


it('opens the saved result link instead of requiring the model to reproduce it', async () => {
    const card = makeCard();
    const wrapper = mount(ConnectorSourceCard, {
        props: { card, saved: { text: '{"status":"SUCCESS"}\n\n[Open generated image](https://example.test/generated)' },
            unavailable: false },
        global: { stubs: { UIcon: true } },
    });
    const link = wrapper.get('a');
    expect(link.text()).toContain('Open generated image');
    await link.trigger('click');
    expect(card.openLink).toHaveBeenCalledWith('https://example.test/generated');
});

it('keeps a useful connector error instead of only showing a generic failure', () => {
    const wrapper = mount(ConnectorSourceCard, {
        props: { card: makeCard(), saved: { text: 'Unexpected image job ID', isError: true }, unavailable: false },
        global: { stubs: { UIcon: true } },
    });
    expect(wrapper.text()).toContain('Unexpected image job ID');
});
