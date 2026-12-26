import { renderToString } from 'vue/server-renderer';
import { hydrateInNextTask } from '~/utils/hydrate-in-next-task';
import { mount } from '@vue/test-utils';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSSRApp, h, ref, type Component } from 'vue';
import AgentPicker from '~/components/agents/AgentPicker.vue';
import SideNavContentCollapsed from '../SideNavContentCollapsed.vue';
import {
    DEFAULT_WORKSPACE_PROFILE_INVENTORY,
    resolveWorkspaceProfile,
    setResolvedWorkspaceProfile,
    STANDARD_OR3_PROFILE,
} from '~/core/workspace-profiles';
import { isMobile } from '~/state/global';

// Mock the sidebar composables
const defaultMockPages: Array<{
    id: string;
    label: string;
    icon: string;
    order: number;
    component: ReturnType<typeof vi.fn>;
}> = [
    {
        id: 'test-page-1',
        label: 'Test Page 1',
        icon: 'pixelarticons:test',
        order: 100,
        component: vi.fn(),
    },
    {
        id: 'test-page-2',
        label: 'Test Page 2',
        icon: 'pixelarticons:test2',
        order: 50,
        component: vi.fn(),
    },
];
const mockListSidebarPages = ref(defaultMockPages.map((page) => ({ ...page })));

const mockActivePageId = ref('sidebar-home');
const mockSetActivePage = vi.fn().mockResolvedValue(true);
const mockToastAdd = vi.fn();
const mockPrefetch = vi.fn();
const mockHydrated = vi.fn();

const agents = vi.hoisted(() => ({ connected: [] as object[], start: vi.fn(), error: { value: '' } }));
vi.mock('~/composables/agents/useAgentNavigation', async () => {
    const { computed } = await import('vue');
    return { useAgentNavigation: () => ({ connected: computed(() => agents.connected), newAgentThread: agents.start, error: agents.error }) };
});
const agent = (id: string, displayName: string) => ({ id, displayName, agentKey: 'hermes', profileId: 'default' });

vi.mock('~/composables/sidebar/useSidebarPages', () => ({
    useSidebarPages: () => ({
        listSidebarPages: mockListSidebarPages,
        prefetchSidebarPage: mockPrefetch,
    }),
}));

vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({
    useActiveSidebarPage: () => ({
        activePageId: mockActivePageId,
        setActivePage: mockSetActivePage,
    }),
}));

vi.mock('#imports', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#imports')>();
    return {
        ...actual,
        tryUseNuxtApp: () => ({ isHydrating: true, deferHydration: () => mockHydrated }),
        useRuntimeConfig: () => ({
            public: {
                features: {},
                or3: {
                    site: {},
                    limits: {},
                    ui: {},
                    legal: {},
                },
            },
        }),
        useToast: () => ({
            add: mockToastAdd,
        }),
    };
});

vi.mock('~/composables/sidebar/useSidebarSections', () => ({
    useSidebarFooterActions: () => ref([]),
}));

function mountRail(overrides: Record<string, Component | boolean> = {}) {
    return mount(SideNavContentCollapsed, {
        global: {
            stubs: {
                UIcon: true,
                UButton: { template: '<button><slot /></button>' },
                UTooltip: { template: '<div><slot /></div>' },
                SideBottomNav: true,
                ClientOnly: { template: '<div><slot /></div>' },
                ...overrides,
            },
        },
    });
}

describe('SideNavContentCollapsed', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        agents.connected = [];
        agents.error.value = '';
        mockListSidebarPages.value = defaultMockPages.map((page) => ({
            ...page,
        }));
        mockActivePageId.value = 'sidebar-home';
        mockSetActivePage.mockResolvedValue(true);
        isMobile.value = false;
        setResolvedWorkspaceProfile(
            resolveWorkspaceProfile(
                STANDARD_OR3_PROFILE,
                DEFAULT_WORKSPACE_PROFILE_INVENTORY,
                { maxDesktopPanes: 3, mobilePolicy: 'single-pane' }
            )
        );
    });

    it('skips client-only rail items until the viewport expands', async () => {
        const media = Object.assign(new EventTarget(), { matches: true });
        const match = vi.fn(() => media);
        vi.stubGlobal('matchMedia', match);
        const wrapper = mountRail();
        try {
            expect(match).toHaveBeenCalledWith('(max-width: 767.98px)');
            expect(wrapper.findAll('#nav-pages-section, #bottom-nav')).toHaveLength(0);
            media.matches = false;
            media.dispatchEvent(new Event('change'));
            await wrapper.vm.$nextTick();
            expect(wrapper.findAll('#nav-pages-section, #bottom-nav')).toHaveLength(2);
        } finally {
            wrapper.unmount();
            vi.unstubAllGlobals();
        }
    });

    it('hydrates the collapsed rail in place without markup warnings', async () => {
        const createApp = () => {
            const app = createSSRApp({ setup() {
                const rail = hydrateInNextTask(SideNavContentCollapsed);
                return () => h(rail);
            } });
            app.component('ClientOnly', () => h('span'));
            app.component('UButton', { template: '<button />' });
            for (const name of ['UPopover', 'UTooltip', 'UIcon', 'UDropdownMenu']) {
                app.component(name, { template: '<div><slot /></div>' });
            }
            return app;
        };
        const host = document.createElement('div');
        host.innerHTML = await renderToString(createApp());
        const button = host.querySelector('#btn-create');
        expect(button).toBeTruthy();
        const app = createApp();
        const warn = vi.spyOn(console, 'warn');
        const error = vi.spyOn(console, 'error');
        try {
            app.mount(host);
            await vi.waitFor(() => expect(mockHydrated).toHaveBeenCalledOnce());
            expect(host.querySelector('#btn-create')).toBe(button);
            expect(warn).not.toHaveBeenCalled();
            expect(error).not.toHaveBeenCalled();
        } finally {
            app.unmount();
            warn.mockRestore();
            error.mockRestore();
        }
    });

    it('renders built-in controls', async () => {
        const wrapper = mountRail({
            UIcon: { template: '<span><slot /></span>' },
            UPopover: {
                template: '<div><slot /><slot name="content" /></div>',
            },
            SideBottomNav: { template: '<nav />' },
        });

        // One "+" replaces the separate new chat/search/document/project buttons.
        expect(wrapper.find('#btn-create').attributes('aria-label')).toBe('New');
        expect(wrapper.find('#btn-search').exists()).toBe(false);
        expect(
            wrapper.findAll('#rail-create-menu button').map((b) => b.text())
        ).toEqual(['New chat', 'New document', 'New project']);
        expect(
            wrapper.findAll('#rail-create-menu button').map((b) => b.attributes('aria-label'))
        ).toEqual(['New chat', 'New document', 'New project']);

        await wrapper.find('#rail-create-document').trigger('click');
        expect(wrapper.emitted('new-document')).toHaveLength(1);
        expect(wrapper.emitted('new-chat')).toBeUndefined();

        // Dashboard now sits with Home at the top of the rail.
        await wrapper.find('#btn-dashboard').trigger('click');
        expect(wrapper.emitted('toggle-dashboard')).toHaveLength(1);
    });

    it('puts agents after Chat and starts the chosen one', async () => {
        const popover = { UPopover: { template: '<div><slot /><slot name="content" /></div>' } };
        agents.connected = [agent('one', 'Hermes')];
        const single = mountRail(popover);
        expect(single.findAll('#rail-create-menu button').map((b) => b.text())).toEqual(['Chat', 'Hermes', 'Document', 'Project']);
        await single.get('#rail-create-agent').trigger('click');
        expect(agents.start).toHaveBeenLastCalledWith('one');
        expect(single.emitted('expand-sidebar')).toBeUndefined();

        agents.connected = [agent('one', 'Hermes'), agent('two', 'Codex')];
        const several = mountRail(popover);
        expect(several.findAll('#rail-create-menu > button').map((b) => b.text())).toEqual(['Chat', 'Agents', 'Document', 'Project']);
        // The Agents page has the reason, so a failure opens the sidebar.
        agents.error.value = 'Couldn’t start.';
        const picker = several.getComponent(AgentPicker);
        await several.get('#rail-create-agent').trigger('click');
        expect(picker.props('open')).toBe(true);
        picker.vm.$emit('select', 'two');
        expect(agents.start).toHaveBeenLastCalledWith('two');
        await vi.waitFor(() => expect(several.emitted('expand-sidebar')).toHaveLength(1));
    });

    it('warms a page on hover, focus and press without selecting it', async () => {
        const wrapper = mountRail();
        const button = wrapper.get('#btn-page-test-page-1');
        for (const event of ['pointerenter', 'focus', 'pointerdown']) {
            await button.trigger(event);
            expect(mockPrefetch).toHaveBeenCalledWith('test-page-1');
            mockPrefetch.mockClear();
        }
        expect(mockSetActivePage).not.toHaveBeenCalled();
        wrapper.unmount();
    });

    it('handles page selection with canActivate success', async () => {
        const wrapper = mountRail({
            UIcon: { template: '<span><slot /></span>' },
            UButton: {
                template:
                    '<button @click="$emit(\'click\')"><slot /></button>',
                emits: ['click'],
            },
            SideBottomNav: { template: '<nav />' },
        });

        // Find the test page button by its icon attribute
        const testPageButton = wrapper.find('#btn-page-test-page-1');
        expect(testPageButton.exists()).toBe(true);

        await testPageButton.trigger('click');
        expect(mockSetActivePage).toHaveBeenCalledWith('test-page-1');
    });

    it('handles page selection with canActivate failure', async () => {
        mockSetActivePage.mockResolvedValue(false);

        const wrapper = mountRail({
            UIcon: { template: '<span><slot /></span>' },
            UButton: {
                template:
                    '<button @click="$emit(\'click\')"><slot /></button>',
                emits: ['click'],
            },
            SideBottomNav: { template: '<nav />' },
        });

        const testPageButton = wrapper.find('#btn-page-test-page-1');

        await testPageButton.trigger('click');

        expect(mockSetActivePage).toHaveBeenCalledWith('test-page-1');
        expect(mockToastAdd).toHaveBeenCalledWith({
            title: 'Cannot switch page',
            description: 'Unable to activate "Test Page 1"',
            color: 'neutral',
        });
    });

    it('maintains keyboard accessibility', () => {
        const wrapper = mountRail();

        // Should render page buttons with accessibility attributes
        const testPageButton = wrapper.find('#btn-page-test-page-1');
        expect(testPageButton.exists()).toBe(true);
        expect(testPageButton.attributes('aria-label')).toBe('Test Page 1');
        expect(testPageButton.attributes('aria-pressed')).toBe('false');
    });

    it('activates a page once when Enter produces a native button click', async () => {
        const wrapper = mountRail();
        const button = wrapper.find('#btn-page-test-page-1');
        await button.trigger('keydown', { key: 'Enter' });
        await button.trigger('click');
        expect(mockSetActivePage).toHaveBeenCalledTimes(1);
        expect(mockSetActivePage).toHaveBeenCalledWith('test-page-1');
    });

    it('filters out default page from navigation', () => {
        // Update mock to include home page
        mockListSidebarPages.value = [
            {
                id: 'sidebar-home',
                label: 'Home',
                icon: 'pixelarticons:home',
                order: 0,
                component: vi.fn(),
            },
            {
                id: 'test-page',
                label: 'Test Page',
                icon: 'pixelarticons:test',
                order: 100,
                component: vi.fn(),
            },
        ];

        const wrapper = mountRail();

        // Should render the hardcoded Home button (once) and test page
        // The home page should be filtered from the dynamic list to avoid duplication
        const homeButtons = wrapper.findAll(
            'button[icon="pixelarticons:home"]'
        );
        expect(homeButtons.length).toBe(1); // Only the hardcoded Home button
        expect(wrapper.html()).toContain('Test Page');
    });

    it('shows hardcoded home button when home page is not in sidebar pages list', () => {
        // Reset to default mock (no home page in list)
        mockListSidebarPages.value = [
            {
                id: 'test-page-1',
                label: 'Test Page 1',
                icon: 'pixelarticons:test',
                order: 100,
                component: vi.fn(),
            },
            {
                id: 'test-page-2',
                label: 'Test Page 2',
                icon: 'pixelarticons:test2',
                order: 50,
                component: vi.fn(),
            },
        ];

        const wrapper = mountRail();

        // Should render the hardcoded Home button and the test pages
        const homeButtons = wrapper.findAll(
            'button[icon="pixelarticons:home"]'
        );
        expect(homeButtons.length).toBe(1); // Only the hardcoded Home button
        expect(wrapper.html()).toContain('Test Page 1');
        expect(wrapper.html()).toContain('Test Page 2');
    });

    it('applies profile ordering, grouping and visibility to desktop pages', () => {
        setResolvedWorkspaceProfile(
            resolveWorkspaceProfile(
                {
                    schemaVersion: 1,
                    id: 'sidebar-projection',
                    label: 'Sidebar projection',
                    navigation: {
                        defaultPageId: 'test-page-2',
                        order: ['test-page-2'],
                        hidden: ['sidebar-home', 'test-page-1'],
                        groups: [
                            {
                                id: 'tools',
                                label: 'Tools',
                                items: ['test-page-2'],
                            },
                        ],
                    },
                },
                {
                    ...DEFAULT_WORKSPACE_PROFILE_INVENTORY,
                    navigation: [
                        { id: 'sidebar-home' },
                        { id: 'test-page-1' },
                        { id: 'test-page-2' },
                    ],
                },
                { maxDesktopPanes: 3, mobilePolicy: 'single-pane' }
            )
        );

        const wrapper = mountRail();

        expect(wrapper.find('[aria-label="Home"]').exists()).toBe(false);
        expect(
            wrapper.find('[aria-label="Test Page 1"]').exists()
        ).toBe(false);
        expect(
            wrapper.find('[aria-label="Test Page 2"]').exists()
        ).toBe(true);
        expect(
            wrapper.find('[data-profile-navigation-group="tools"]').exists()
        ).toBe(true);
    });

    it('uses the profile mobile bottom-navigation subset', () => {
        isMobile.value = true;
        setResolvedWorkspaceProfile(
            resolveWorkspaceProfile(
                {
                    schemaVersion: 1,
                    id: 'mobile-projection',
                    label: 'Mobile projection',
                    navigation: {
                        order: [
                            'sidebar-home',
                            'test-page-1',
                            'test-page-2',
                        ],
                    },
                    mobile: {
                        bottomNavigation: ['test-page-1'],
                        defaultPageId: 'test-page-1',
                    },
                },
                {
                    ...DEFAULT_WORKSPACE_PROFILE_INVENTORY,
                    navigation: [
                        { id: 'sidebar-home' },
                        { id: 'test-page-1' },
                        { id: 'test-page-2' },
                    ],
                },
                { maxDesktopPanes: 3, mobilePolicy: 'single-pane' }
            )
        );

        const wrapper = mountRail();

        expect(wrapper.find('[aria-label="Home"]').exists()).toBe(false);
        expect(
            wrapper.find('[aria-label="Test Page 1"]').exists()
        ).toBe(true);
        expect(
            wrapper.find('[aria-label="Test Page 2"]').exists()
        ).toBe(false);
    });
});
