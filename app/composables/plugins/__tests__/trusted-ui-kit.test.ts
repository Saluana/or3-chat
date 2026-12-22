import { expect, it, vi } from 'vitest';
import { isReadonly, ref, shallowRef } from 'vue';
import { createTrustedUiKit } from '../trusted-ui-kit';

const activeTheme = ref('first');
const activeComponents = shallowRef({});
vi.mock('#app', () => ({ useNuxtApp: () => ({ $theme: { activeTheme, activeComponents } }) }));
vi.mock('~/composables/core/useResponsiveState', () => ({ useResponsiveState: () => ({}) }));
vi.mock('~/composables/chat/useChatInputTheme', () => ({ useChatInputTheme: vi.fn() }));
vi.mock('or3-scroll', () => ({ Or3Scroll: {} }));
vi.mock('streamdown-vue', () => ({ StreamMarkdown: {}, useShikiHighlighter: vi.fn() }));
vi.mock('@nuxt/ui/components/Alert.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Input.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/SelectMenu.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({ default: {} }));
vi.mock('~/components/chat/ChatComposerShell.vue', () => ({ default: {} }));
vi.mock('~/components/chat/ChatMessage.vue', () => ({ default: {} }));
vi.mock('~/components/sidebar/SidebarEmptyState.vue', () => ({ default: {} }));
vi.mock('~/components/sidebar/SidebarGroupHeader.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/FieldGroup.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Tabs.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Textarea.vue', () => ({ default: {} }));
vi.mock('~/components/chat/MessageAttachmentsGallery.vue', () => ({ default: {} }));

it('exposes live readonly theme refs', () => {
    const { theme } = createTrustedUiKit();
    expect(isReadonly(theme.active)).toBe(true);
    expect(isReadonly(theme.activeComponents)).toBe(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
        theme.active.value = 'forged';
        theme.activeComponents.value = { forged: {} };
        expect(activeTheme.value).toBe('first');
        expect(activeComponents.value).toEqual({});
        activeTheme.value = 'second';
        activeComponents.value = { button: {} };
        expect(theme.active.value).toBe('second');
        expect(theme.activeComponents.value).toHaveProperty('button');
    } finally {
        warn.mockRestore();
    }
});
