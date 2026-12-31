import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { shallowMount } from '@vue/test-utils';
import DocumentAiPanel from '../DocumentAiPanel.vue';
import DocumentAiPromptEditor from '../DocumentAiPromptEditor.vue';

const identity = vi.hoisted(() => ({ account: 'alice', workspace: 'first' }));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({
    getLocalWorkspaceSession: () => ({ user: { id: identity.account } }),
}));
vi.mock('~/db/client', async original => ({
    ...await original<typeof import('~/db/client')>(), getDb: () => ({ name: identity.workspace }),
}));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/core/useResponsiveState', () => ({ useResponsiveState: () => ({ isMobile: ref(false) }) }));
vi.mock('~/composables/chat/useModelStore', () => ({ useModelStore: () => ({
    catalog: ref([]), favoriteModels: ref([]), fetchModels: async () => [], loadCachedModels: async () => [], getFavoriteModels: async () => [],
}) }));

function panel(documentId = 'shared') {
    return shallowMount(DocumentAiPanel, {
        props: { documentId, status: 'idle', resolvedReview: 0, error: '', tokenEstimate: 0,
            proposal: null, stale: false, selectionAvailable: false, selectedText: '',
            pluginActions: [], focusNonce: 0, autocompleteEnabled: false },
        global: { directives: { theme: () => {} }, stubs: {
            ChatComposerShell: { template: '<section><slot /></section>' }, UButton: true,
        } },
    });
}

it('preserves a second panel’s newer prompt when the first review finishes', async () => {
    const first = panel('multi-panel');
    const second = panel('multi-panel');
    first.getComponent(DocumentAiPromptEditor).vm.$emit('update:modelValue', 'Earlier request');
    first.getComponent(DocumentAiPromptEditor).vm.$emit('submit');
    second.getComponent(DocumentAiPromptEditor).vm.$emit('update:modelValue', 'New draft');
    await first.setProps({ resolvedReview: 1 });
    expect(first.getComponent(DocumentAiPromptEditor).props('modelValue')).toBe('');
    first.unmount();
    second.unmount();
    const restored = panel('multi-panel');
    expect(restored.getComponent(DocumentAiPromptEditor).props('modelValue')).toBe('New draft');
    restored.unmount();
});

it('restores only the originating AI prompt, retains a request through preview and clears on resolution', async () => {
    let wrapper = panel();
    const input = () => wrapper.getComponent(DocumentAiPromptEditor);
    input().vm.$emit('update:modelValue', '  Keep my wording  ');
    wrapper.unmount();
    identity.account = 'bob';
    wrapper = panel();
    expect(input().props('modelValue')).toBe('');
    wrapper.unmount();
    identity.account = 'alice';
    identity.workspace = 'second';
    wrapper = panel();
    expect(input().props('modelValue')).toBe('');
    wrapper.unmount();
    identity.workspace = 'first';
    wrapper = panel('another');
    expect(input().props('modelValue')).toBe('');
    wrapper.unmount();
    wrapper = panel();
    expect(input().props('modelValue')).toBe('  Keep my wording  ');
    input().vm.$emit('submit');
    await wrapper.setProps({ status: 'preview' });
    wrapper.unmount();
    wrapper = panel();
    expect(input().props('modelValue')).toBe('  Keep my wording  ');
    expect(wrapper.text()).toContain('Request restored');
    await wrapper.setProps({ resolvedReview: 1 });
    wrapper.unmount();
    wrapper = panel();
    expect(input().props('modelValue')).toBe('');
    wrapper.unmount();
});

it.each(['draft', 'submitted'])('does not clear another panel’s identical %s when the first review finishes', async kind => {
    const id = 'same-request-' + kind;
    const first = panel(id);
    const second = panel(id);
    const shared = 'Shorten the selected paragraph';
    try {
        first.getComponent(DocumentAiPromptEditor).vm.$emit('update:modelValue', shared);
        first.getComponent(DocumentAiPromptEditor).vm.$emit('submit');
        second.getComponent(DocumentAiPromptEditor).vm.$emit('update:modelValue', shared);
        if (kind === 'submitted') second.getComponent(DocumentAiPromptEditor).vm.$emit('submit');
        await first.setProps({ resolvedReview: 1 });
        expect(first.getComponent(DocumentAiPromptEditor).props('modelValue')).toBe('');
    } finally {
        first.unmount();
        second.unmount();
    }
    const restored = panel(id);
    try {
        expect(restored.getComponent(DocumentAiPromptEditor).props('modelValue')).toBe(shared);
        expect(restored.text().includes('Request restored')).toBe(kind === 'submitted');
    } finally { restored.unmount(); }
});

it('keeps a rewritten request whose wording returns to the same text before resolution', async () => {
    const wrapper = panel('same-panel-rewrite');
    try {
        const input = wrapper.getComponent(DocumentAiPromptEditor);
        input.vm.$emit('update:modelValue', 'Shorten');
        input.vm.$emit('submit');
        input.vm.$emit('update:modelValue', 'Shorten again');
        input.vm.$emit('update:modelValue', 'Shorten');
        await wrapper.setProps({ resolvedReview: 1 });
        expect(input.props('modelValue')).toBe('Shorten');
    } finally { wrapper.unmount(); }
});
