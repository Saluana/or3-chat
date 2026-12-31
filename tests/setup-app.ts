import { testRuntimeConfig } from './setup';
import 'fake-indexeddb/auto';
// Global test setup: mock heavy virtualization lib to avoid jsdom/Bun hangs.
import { vi } from 'vitest';
import { defineComponent, h, computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { config } from '@vue/test-utils';

const PassthroughDiv = defineComponent({
    name: 'PassthroughDiv',
    template: '<div><slot /></div>',
});

const UIconStub = defineComponent({
    name: 'UIcon',
    props: {
        name: { default: '' },
    },
    template: '<span class="u-icon" :data-name="String(name)"><slot /></span>',
});

const UButtonStub = defineComponent({
    name: 'UButton',
    emits: ['click'],
    template:
        '<button type="button" @click="$emit(\'click\', $event)"><slot /></button>',
});

config.global.stubs = {
    ...config.global.stubs,
    UIcon: UIconStub,
    UButton: UButtonStub,
    UCard: PassthroughDiv,
    UPopover: PassthroughDiv,
    UTooltip: PassthroughDiv,
    UInput: PassthroughDiv,
    UForm: PassthroughDiv,
    ClientOnly: PassthroughDiv,
    ChatSettingsPopover: PassthroughDiv,
    Suspense: PassthroughDiv,
};

config.global.config = {
    ...(config.global.config ?? {}),
    warnHandler(msg, instance, trace) {
        // Ignore Vue's one-time Suspense experimental warning in unit tests.
        if (msg.includes('<Suspense> is an experimental feature')) return;
        console.warn(msg, instance, trace);
    },
};

// Nuxt macro stub for non-Nuxt Vitest runtime.
// Many pages call definePageMeta() without an explicit import.
(globalThis as any).definePageMeta = () => {};

// Nuxt auto-imports Vue composables. Make the common ones available globally so
// Nuxt pages can mount under plain Vitest + Vite.
(globalThis as any).ref = ref;
(globalThis as any).computed = computed;
(globalThis as any).watch = watch;
(globalThis as any).onMounted = onMounted;
(globalThis as any).onUnmounted = onUnmounted;

// Polyfill ResizeObserver for jsdom
class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
}
(globalThis as any).ResizeObserver = ResizeObserver;

// Mock errors utility globally for all tests
vi.mock('~/utils/errors', async (importOriginal) => {
    const actual = await importOriginal<typeof import('~/utils/errors')>();
    return { ...actual, reportError: vi.fn(), err: vi.fn(actual.err) };
});

// Both Nuxt auto-imports and direct imports get fresh refs and spies per call.
function createChatStub() {
    return {
        messages: ref([]),
        loading: ref(false),
        streamId: ref(null),
        streamState: ref({ text: '', reasoningText: '', finalized: true }),
        tailAssistant: ref(null),
        threadId: ref(null),
        sendMessage: vi.fn(),
        retryMessage: vi.fn(),
        abort: vi.fn(),
        clear: vi.fn(),
    };
}

vi.mock('~/composables/chat/useAi', () => ({ useChat: createChatStub }));
(globalThis as Record<string, unknown>).useChat = createChatStub;

// Mock useNuxtApp globally
vi.mock('#app', async () => {
    const { ref } = await import('vue');
    return {
        useNuxtApp: () => ({
            $iconRegistry: {
                resolve: (token: string) => {
                    if (token === 'sidebar.page.home')
                        return 'pixelarticons:home';
                    return token;
                },
            },
            $theme: {
                activeTheme: ref('light'),
                current: ref('light'),
                resolversVersion: ref(0),
                getTheme: () => undefined,
                getResolver: () => ({ resolve: () => ({ props: {} }) }),
                setActiveTheme: vi.fn(),
            },
        }),
        defineNuxtPlugin: (plugin: unknown) => plugin,
        useState: (_key: string, init?: () => unknown) => ref(init?.()),
    };
});

// Mock useThemeOverrides globally
vi.mock('~/composables/useThemeResolver', () => ({
    useThemeOverrides: () => computed(() => ({})),
    useThemeResolver: () => ({
        activeTheme: { value: 'light' },
        resolveOverrides: () => ({}),
        setActiveTheme: vi.fn(),
    }),
}));

// Mock #imports
vi.mock('#imports', async (importOriginal) => {
    // Return the actual module first to allow @clerk/nuxt to resolve it
    const actual = await importOriginal<typeof import('#imports')>();
    return {
        ...actual,
        useNuxtApp: () => ({
            $iconRegistry: {
                resolve: (token: string) => {
                    if (token === 'sidebar.page.home') return 'pixelarticons:home';
                    return token;
                },
            },
            $theme: {
                activeTheme: { value: 'light' },
                current: { value: 'light' },
                resolversVersion: { value: 0 },
                getTheme: () => undefined,
                getResolver: () => ({ resolve: () => ({ props: {} }) }),
                setActiveTheme: vi.fn(),
            },
        }),
        useChat: (...args: unknown[]) => {
            const g = globalThis as Record<string, unknown>;
            const fn = g.useChat as ((...a: unknown[]) => unknown) | undefined;
            return fn ? fn(...args) : undefined;
        },
        useToast: () => ({ add: vi.fn() }),
        useRoute: () => ({ query: {} }),
        useRouter: () => ({ replace: vi.fn() }),
        useHooks: () => ({
            on: vi.fn().mockReturnValue(() => {}),
            off: vi.fn(),
            doAction: vi.fn(),
        }),
        useRuntimeConfig: vi.fn(() => testRuntimeConfig.value),
        useState: (key: string, init?: () => unknown) => {
            const state = new Map();
            if (!state.has(key) && init) {
                state.set(key, init());
            }
            return { value: state.get(key) };
        },
        useHead: vi.fn(),
        useColorMode: () => ({ value: 'light' }),
        useIcon: (token: string) => ({ value: token }),
    };
});

vi.mock('or3-scroll', () => {
    const Base = defineComponent({
        name: 'MockOr3Scroll',
        props: {
            items: { type: Array, default: () => [] },
            itemKey: { type: Function },
        },
        setup(props, { slots }) {
            return () =>
                h(
                    'div',
                    { class: 'mock-or3-scroll' },
                    [
                        slots.header ? slots.header() : null,
                        ...(props.items as unknown[]).map(
                            (item: unknown, index: number) =>
                                slots.default
                                    ? slots.default({ item, index })
                                    : null
                        ),
                        slots.footer ? slots.footer() : null,
                    ]
                );
        },
    });
    return {
        Or3Scroll: Base,
    };
});
