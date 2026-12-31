import { vi } from 'vitest';
import { ref } from 'vue';

// Leave persistence, workspace hooks and default prompt ownership to each suite.
vi.mock('~/composables/core/usePanePrompt', () => ({
    clearPanePendingPrompt: vi.fn(),
    getPanePendingPrompt: vi.fn(() => null),
    setPanePendingPrompt: vi.fn(),
}));

vi.mock('~/composables/chat/useActivePrompt', () => ({
    useActivePrompt: () => ({
        activePromptId: ref(null),
        clearActivePrompt: vi.fn(),
    }),
}));

vi.mock('~/composables/core/useTokenizer', () => ({
    useTokenizer: () => ({
        countTokensBatch: vi.fn(async (items: Array<{ key: string }>) =>
            Object.fromEntries(items.map((item) => [item.key, 3]))
        ),
    }),
}));

export const promptControls = {
    DialogTitle: { template: '<h2><slot /></h2>' },
    DialogDescription: { template: '<p><slot /></p>' },
    UButton: {
        inheritAttrs: false,
        emits: ['click'],
        template:
            '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>',
    },
    UInput: {
        props: ['modelValue', 'size'],
        emits: ['update:modelValue'],
        template:
            '<input :value="modelValue" v-bind="$attrs" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    },
    USelectMenu: {
        template: '<select />',
    },
    UPopover: {
        template: '<div><slot /><slot name="content" /></div>',
    },
    UDropdownMenu: {
        template: '<div><slot /></div>',
    },
    UIcon: {
        template: '<i />',
    },
};
