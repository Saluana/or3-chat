import { mount } from '@vue/test-utils';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { defineComponent, ref, type Component } from 'vue';
import AgentPicker from '~/components/agents/AgentPicker.vue';
import SideMobileBottomNav from '../SideMobileBottomNav.vue';
import {
    DEFAULT_WORKSPACE_PROFILE_INVENTORY,
    resolveWorkspaceProfile,
    setResolvedWorkspaceProfile,
    STANDARD_OR3_PROFILE,
} from '~/core/workspace-profiles';
import { setGlobalSidebarLayoutApi } from '~/utils/sidebarLayoutApi';

const clientKind = vi.hoisted(() => vi.fn(() => 'none'));
vi.mock('~/composables/agents/agentTransport', async importOriginal => ({
    ...await importOriginal<typeof import('~/composables/agents/agentTransport')>(),
    agentClientKind: clientKind,
}));
vi.mock('~/features/desktop/DesktopAccountItem.vue', () => ({
    __esModule: true,
    default: { template: '<button data-desktop-account>Sign in</button>' },
}));

// Mock the sidebar composables
const defaultMockPages: Array<{
    id: string;
    label: string;
    icon: string;
    order: number;
    component: ReturnType<typeof vi.fn>;
}> = [
    {
        id: 'sidebar-files',
        label: 'Files',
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
const mockNavigateTo = vi.fn();
const mockCloseSidebarIfMobile = vi.fn();
const mockResolveAuthUiAdapter = vi.hoisted(() =>
    vi.fn<() => { id: string; component: Component } | null>(() => null)
);

const testConfig = {
    public: {
        ssrAuthEnabled: false,
        authProvider: 'basic-auth',
        openRouter: {
            allowUserOverride: true,
            hasInstanceKey: false,
            requireUserKey: false,
        },
        features: {},
        or3: {
            site: {},
            limits: {},
            ui: {},
            legal: {},
        },
    },
};

const agents = vi.hoisted(() => ({ connected: [] as object[], start: vi.fn() }));
vi.mock('~/composables/agents/useAgentNavigation', async () => {
    const { computed } = await import('vue');
    return { useAgentNavigation: () => ({ connected: computed(() => agents.connected), newAgentThread: agents.start }) };
});
const agent = (id: string, displayName: string) => ({ id, displayName, agentKey: 'hermes', profileId: 'default' });

vi.mock('~/composables/sidebar/useSidebarPages', () => ({
    useSidebarPages: () => ({
        listSidebarPages: mockListSidebarPages,
    }),
}));

vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({
    useActiveSidebarPage: () => ({
        activePageId: mockActivePageId,
        setActivePage: mockSetActivePage,
    }),
}));

vi.mock('~/core/auth/useOpenrouter', () => ({
    useOpenRouterAuth: () => ({
        startLogin: vi.fn(),
        logoutOpenRouter: vi.fn(),
        isLoggingIn: ref(false),
    }),
}));

// Exercise the states that previously made System appear in More.
const mockSessionData = ref<{ session: Record<string, unknown> | null } | null>(null);
function signedIn(session: Record<string, unknown>) {
    mockSessionData.value = { session: { authenticated: true, ...session } };
}
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: mockSessionData }),
    getCachedSessionContext: () => mockSessionData.value,
}));

vi.mock('~/core/auth-ui/registry', () => ({
    resolveAuthUiAdapter: mockResolveAuthUiAdapter,
}));

vi.mock('#imports', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#imports')>();
    return {
        ...actual,
        useNuxtApp: () => ({
            $iconRegistry: {
                resolve: (token: string) => token,
            },
            $theme: {
                activeTheme: ref('light'),
                getResolver: () => ({ resolve: () => ({ props: {} }) }),
                setActiveTheme: vi.fn(),
            },
        }),
        useRuntimeConfig: () => testConfig,
        useHead: vi.fn(),
        useToast: () => ({
            add: mockToastAdd,
        }),
        navigateTo: (...args: unknown[]) => mockNavigateTo(...args),
    };
});

function useMobileProjectionProfile() {
    setResolvedWorkspaceProfile(
        resolveWorkspaceProfile(
            {
                schemaVersion: 1,
                id: 'mobile-projection',
                label: 'Mobile projection',
                navigation: {
                    order: ['sidebar-home', 'sidebar-files', 'test-page-2'],
                },
                mobile: {
                    bottomNavigation: ['sidebar-home', 'sidebar-files'],
                    defaultPageId: 'sidebar-home',
                },
            },
            {
                ...DEFAULT_WORKSPACE_PROFILE_INVENTORY,
                navigation: [
                    { id: 'sidebar-home' },
                    { id: 'sidebar-files' },
                    { id: 'test-page-2' },
                ],
            },
            { maxDesktopPanes: 3, mobilePolicy: 'single-pane' }
        )
    );
}

function mountComponent() {
    return mount(SideMobileBottomNav, {
        global: {
            stubs: {
                Teleport: true,
                UIcon: { template: '<span><slot /></span>' },
                UButton: {
                    template:
                        '<button @click="$emit(\'click\')"><slot /></button>',
                    emits: ['click'],
                },
                UModal: {
                    props: ['open'],
                    template: '<div v-if="open"><slot name="content" /></div>',
                },
                UPopover: {
                    template:
                        '<div class="u-popover-stub"><slot /><slot name="content" /></div>',
                },
                SidebarAuthButtonFallback: {
                    template: '<div class="auth-button-stub" />',
                },
                NuxtLink: { template: '<a><slot /></a>' },
            },
        },
    });
}

async function openMoreSheet(
    wrapper: ReturnType<typeof mountComponent>
) {
    await wrapper.find('#mobile-nav-more').trigger('click');
}

describe('SideMobileBottomNav', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        agents.connected = [];
        mockListSidebarPages.value = defaultMockPages.map((page) => ({
            ...page,
        }));
        mockActivePageId.value = 'sidebar-home';
        mockSetActivePage.mockResolvedValue(true);
        testConfig.public.ssrAuthEnabled = false;
        mockSessionData.value = null;
        mockResolveAuthUiAdapter.mockReturnValue(null);
        setGlobalSidebarLayoutApi({
            close: vi.fn(),
            open: vi.fn(),
            toggleCollapse: vi.fn(),
            expand: vi.fn(),
            isMobile: () => true,
            closeSidebarIfMobile: mockCloseSidebarIfMobile,
        });
        setResolvedWorkspaceProfile(
            resolveWorkspaceProfile(
                STANDARD_OR3_PROFILE,
                DEFAULT_WORKSPACE_PROFILE_INVENTORY,
                { maxDesktopPanes: 3, mobilePolicy: 'single-pane' }
            )
        );
    });

    it('emits focus-search when search is tapped', async () => {
        const wrapper = mountComponent();

        await wrapper.find('#mobile-nav-search').trigger('click');
        expect(wrapper.emitted('focus-search')).toBeTruthy();
    });

    it('renders create menu actions and emits new-chat', async () => {
        const wrapper = mountComponent();

        const createChat = wrapper.find('#mobile-nav-create-chat');
        expect(createChat.exists()).toBe(true);
        expect(wrapper.find('#mobile-nav-create-project').exists()).toBe(true);
        // Documents enabled by default fallback config
        expect(wrapper.find('#mobile-nav-create-document').exists()).toBe(
            true
        );

        await createChat.trigger('click');
        expect(wrapper.emitted('new-chat')).toBeTruthy();
    });

    it('opens the agent sheet from the row after Chat and starts the chosen one', async () => {
        const labels = (menu: ReturnType<typeof mountComponent>) => menu.findAll('.mobile-nav-menu button').map((b) => b.text());
        expect(labels(mountComponent())).toEqual(['New chat', 'New document', 'New project']);
        agents.connected = [agent('one', 'Hermes')];
        const single = mountComponent();
        expect(labels(single)).toEqual(['Chat', 'Hermes', 'Document', 'Project']);
        await single.get('#mobile-nav-create-agent').trigger('click');
        expect(agents.start).toHaveBeenLastCalledWith('one');

        agents.connected = [agent('one', 'Hermes'), agent('two', 'Codex')];
        const several = mountComponent();
        expect(labels(several)).toEqual(['Chat', 'Agents', 'Document', 'Project']);
        await several.get('#mobile-nav-create-agent').trigger('click');
        const picker = several.getComponent(AgentPicker);
        expect(picker.props()).toMatchObject({ open: true, mobile: true });
        picker.vm.$emit('select', 'two');
        expect(agents.start).toHaveBeenLastCalledWith('two');
    });

    it('emits new-document and new-project from the create menu', async () => {
        const wrapper = mountComponent();

        await wrapper.find('#mobile-nav-create-document').trigger('click');
        expect(wrapper.emitted('new-document')).toBeTruthy();

        await wrapper.find('#mobile-nav-create-project').trigger('click');
        expect(wrapper.emitted('new-project')).toBeTruthy();
    });

    it('navigates home and activates the home page', async () => {
        mockActivePageId.value = 'sidebar-files';
        const wrapper = mountComponent();

        await wrapper.find('#mobile-nav-home').trigger('click');

        expect(mockNavigateTo).toHaveBeenCalledWith('/');
        expect(mockSetActivePage).toHaveBeenCalledWith('sidebar-home');
    });

    it('keeps overflow profile pages in More, not the tab bar', async () => {
        useMobileProjectionProfile();

        const wrapper = mountComponent();
        expect(
            wrapper.find('#mobile-bottom-nav > #mobile-nav-page-sidebar-files')
                .exists()
        ).toBe(false);

        await openMoreSheet(wrapper);

        expect(wrapper.find('#mobile-nav-page-sidebar-files').exists()).toBe(
            true
        );
        expect(wrapper.find('#mobile-nav-page-test-page-2').exists()).toBe(
            false
        );
        expect(
            wrapper
                .find('.mobile-nav-more-panel #mobile-nav-page-sidebar-files')
                .exists()
        ).toBe(true);
    });

    it('activates a profile page from More', async () => {
        useMobileProjectionProfile();
        const wrapper = mountComponent();

        await openMoreSheet(wrapper);
        await wrapper.find('#mobile-nav-page-sidebar-files').trigger('click');
        expect(mockSetActivePage).toHaveBeenCalledWith('sidebar-files');
    });

    it('shows a toast when page activation is vetoed', async () => {
        mockSetActivePage.mockResolvedValue(false);
        useMobileProjectionProfile();
        const wrapper = mountComponent();

        await openMoreSheet(wrapper);
        await wrapper.find('#mobile-nav-page-sidebar-files').trigger('click');

        expect(mockToastAdd).toHaveBeenCalledWith({
            title: 'Cannot switch page',
            description: 'Unable to activate "Files"',
            color: 'neutral',
        });
    });

    it('opens Plugins from the bar and limits More to Files and Dashboard', async () => {
        useMobileProjectionProfile();
        const id = 'sidebar-plugin-library';
        mockListSidebarPages.value.push({ ...defaultMockPages[0]!, id, label: 'Plugins' });
        const wrapper = mountComponent();
        expect(wrapper.find('#mobile-nav-dashboard').exists()).toBe(false);
        await wrapper.get('#mobile-nav-plugins').trigger('click');
        expect(mockSetActivePage).toHaveBeenCalledWith(id);
        await openMoreSheet(wrapper);
        expect(wrapper.findAll('.more-tile').map(tile => tile.text())).toEqual(['Files', 'Dashboard']);
        await wrapper.get('#mobile-nav-dashboard').trigger('click');
        expect(wrapper.emitted('toggle-dashboard')).toBeTruthy();
        expect(mockCloseSidebarIfMobile).not.toHaveBeenCalled();
    });

    it.each([
        { label: 'local mode', authEnabled: false, session: null },
        { label: 'a workspace owner', authEnabled: true, session: { role: 'owner' } },
        { label: 'a deployment administrator', authEnabled: true, session: { role: 'editor', deploymentAdmin: true } },
    ])('omits the legacy System controls for $label', async ({ authEnabled, session }) => {
        testConfig.public.ssrAuthEnabled = authEnabled;
        if (session) signedIn(session);
        const wrapper = mountComponent();
        await openMoreSheet(wrapper);
        const sheet = wrapper.get('#mobile-nav-more-sheet');

        expect(sheet.text()).toContain('Account');
        expect(sheet.text()).not.toContain('System');
        expect(sheet.find('button[aria-label="Open admin"]').exists()).toBe(false);
    });

    it('offers the Mac account action in More when using the app without an account', async () => {
        clientKind.mockReturnValueOnce('desktop');
        const wrapper = mountComponent();
        await openMoreSheet(wrapper);
        await vi.waitFor(() => expect(wrapper.get('[data-desktop-account]').text()).toBe('Sign in'));
        await wrapper.get('[data-desktop-account]').trigger('click');
        await vi.waitFor(() => expect(wrapper.find('#mobile-nav-more-sheet').exists()).toBe(false));
    });

    it('hides the info button in SSR auth mode', async () => {
        testConfig.public.ssrAuthEnabled = true;
        const wrapper = mountComponent();
        await openMoreSheet(wrapper);
        expect(wrapper.find('#mobile-nav-info').exists()).toBe(false);
    });

    it('requests the provider account adapter in more-sheet layout', async () => {
        testConfig.public.ssrAuthEnabled = true;
        mockResolveAuthUiAdapter.mockReturnValue({
            id: 'basic-auth',
            component: defineComponent({
                props: {
                    layout: { type: String, default: 'rail' },
                },
                template:
                    '<button class="more-row provider-account-row" :data-layout="layout">Account</button>',
            }),
        });

        const wrapper = mountComponent();
        await openMoreSheet(wrapper);

        const account = await vi.waitFor(() => wrapper.get('.provider-account-row'));
        expect(account.attributes('data-layout')).toBe('more-sheet');
        expect(account.classes()).toContain('more-row');
    });

    it('opens More as a bottom sheet with workspace cards', async () => {
        useMobileProjectionProfile();
        const wrapper = mountComponent();

        await openMoreSheet(wrapper);

        expect(wrapper.find('#mobile-nav-more-sheet').exists()).toBe(true);
        expect(wrapper.find('.more-sheet-panel').exists()).toBe(true);
        expect(wrapper.find('.more-tile-label').exists()).toBe(true);
        expect(wrapper.find('.more-section-label').text()).toContain(
            'Workspace'
        );
    });

    it('hides the home button when the profile omits it', async () => {
        setResolvedWorkspaceProfile(
            resolveWorkspaceProfile(
                {
                    schemaVersion: 1,
                    id: 'no-home',
                    label: 'No home',
                    navigation: { order: ['sidebar-files'] },
                    mobile: {
                        bottomNavigation: ['sidebar-files'],
                        defaultPageId: 'sidebar-files',
                    },
                },
                {
                    ...DEFAULT_WORKSPACE_PROFILE_INVENTORY,
                    navigation: [{ id: 'sidebar-files' }],
                },
                { maxDesktopPanes: 3, mobilePolicy: 'single-pane' }
            )
        );

        const wrapper = mountComponent();
        expect(wrapper.find('#mobile-nav-home').exists()).toBe(false);

        await openMoreSheet(wrapper);
        expect(wrapper.find('#mobile-nav-page-sidebar-files').exists()).toBe(
            true
        );
    });

    it('respects profile visibility for the library and pinned destinations in More', async () => {
        const hiddenId = 'profile-hidden-tool';
        const libraryId = 'sidebar-plugin-library';
        const tool = { ...defaultMockPages[0]!, id: hiddenId, label: 'Tool', pluginId: 'example.tool' };
        const visible = { ...tool, id: 'visible-tool', label: 'Visible tool' };
        mockListSidebarPages.value.push(tool, visible, { ...defaultMockPages[0]!, id: libraryId, label: 'Plugins' });
        setResolvedWorkspaceProfile(resolveWorkspaceProfile(
            {
                schemaVersion: 1, id: 'restricted-menu', label: 'Restricted menu',
                navigation: { hidden: [hiddenId, libraryId] },
                mobile: { bottomNavigation: ['sidebar-files'] },
            },
            { ...DEFAULT_WORKSPACE_PROFILE_INVENTORY, navigation: mockListSidebarPages.value },
            { maxDesktopPanes: 3, mobilePolicy: 'single-pane' },
        ));
        const { useRailLayout } = await import('~/composables/sidebar/useRailLayout');
        const rail = useRailLayout();
        rail.pin(hiddenId);
        rail.pin(visible.id);
        const wrapper = mountComponent();
        try {
            await openMoreSheet(wrapper);
            expect(wrapper.find('#mobile-nav-page-' + hiddenId).exists()).toBe(false);
            expect(wrapper.find('#mobile-nav-page-' + libraryId).exists()).toBe(false);
            expect(wrapper.find('#mobile-nav-page-' + visible.id).exists()).toBe(false);
            expect(wrapper.find('#mobile-nav-plugins').exists()).toBe(false);
        } finally {
            wrapper.unmount();
            rail.unpin(hiddenId);
            rail.unpin(visible.id);
        }
    });
});
