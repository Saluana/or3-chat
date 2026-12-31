import { createSideNavProps } from './sidebar-fixtures';
import { mount } from '@vue/test-utils';
import { describe, it, expect, vi } from 'vitest';
import { ref, shallowRef, type Component } from 'vue';
import SideNavContent from '../SideNavContent.vue';
import { setupSidebarTestEnvironment } from '../../../../tests/utils/sidebar-test-helpers';

vi.mock('~/composables/sidebar/useSidebarSearch', () => ({
    useSidebarSearch: () => ({
        query: ref(''),
        threadResults: ref([]),
        projectResults: ref([]),
        documentResults: ref([]),
    }),
}));

vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({
    useActiveSidebarPage: () => ({
        activePageId: ref('sidebar-home'),
        activePageDef: shallowRef({
            id: 'sidebar-home',
            usesDefaultHeader: true,
            component: {
                name: 'SidebarHomePage',
                template:
                    '<div data-testid="sidebar-home-page">Home Page Content</div>',
            },
        }),
        setActivePage: vi.fn().mockResolvedValue(true),
        resetToDefault: vi.fn().mockResolvedValue(true),
    }),
}));

vi.mock('~/db', () => {
    const emptyOrderedRows = () => ({
        orderBy: () => ({
            reverse: () => ({
                filter: () => ({ toArray: async () => [] }),
            }),
        }),
    });
    return {
        db: {
            threads: emptyOrderedRows(),
            projects: emptyOrderedRows(),
            posts: {
                where: () => ({
                    equals: () => ({
                        and: () => ({ toArray: async () => [] }),
                    }),
                }),
            },
        },
        upsert: vi.fn(),
        del: vi.fn(),
        create: vi.fn(),
    };
});

vi.mock('dexie', async (importOriginal) => ({
    ...(await importOriginal<typeof import('dexie')>()),
    liveQuery: () => ({
        subscribe: () => ({ unsubscribe() {} }),
    }),
}));

vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({
        on: vi.fn().mockReturnValue(() => {}),
        off: vi.fn(),
        addAction: vi.fn(),
        removeAction: vi.fn(),
        doAction: vi.fn(),
        applyFilters: vi.fn((_, value) => Promise.resolve(value)),
    }),
}));

// Setup test environment
setupSidebarTestEnvironment();

// Minimal stubs for child components (focus is resize logic wiring)
vi.mock('~/components/sidebar/SidebarVirtualList.vue', () => ({
    default: {
        name: 'SidebarVirtualList',
        props: [
            'height',
            'projects',
            'threads',
            'documents',
            'displayDocuments',
            'expandedProjects',
            'activeSections',
            'activeThread',
            'activeDocument',
            'activeThreads',
            'activeDocuments',
        ],
        template: '<div class="virtual-list" />',
    },
}));
vi.mock('~/components/sidebar/SideNavHeader.vue', () => ({
    default: {
        name: 'SideNavHeader',
        props: ['sidebarQuery', 'activeSections', 'projects'],
        template: '<header class="side-nav-header" />',
    },
}));

function mountPage(stubs: Record<string, Component>) {
    return mount(SideNavContent, {
        props: createSideNavProps(),
        global: {
            stubs: {
                ClientOnly: { template: '<div><slot /></div>' },
                UIcon: true,
                UButton: true,
                UTooltip: true,
                ...stubs,
            },
        },
    });
}

describe('SideNavContent', () => {
    describe('Dynamic page rendering', () => {
        it('renders default page component with proper props', async () => {
            const wrapper = mountPage({
                SidebarHomePage: {
                    template:
                        '<div data-testid="sidebar-home-page">Home Page Content</div>',
                },
            });

            await wrapper.vm.$nextTick();

            // Should render the home page component
            expect(
                wrapper.find('[data-testid="sidebar-home-page"]').exists()
            ).toBe(true);
            expect(wrapper.text()).toContain('Home Page Content');
        });

        it('shows header for pages that use default header', async () => {
            const wrapper = mountPage({
                SideNavHeader: {
                    template:
                        '<div data-testid="side-nav-header">Header</div>',
                },
                SidebarHomePage: { template: '<div>Home Page</div>' },
            });

            await wrapper.vm.$nextTick();

            // Should show header for default page
            expect(
                wrapper.find('[data-testid="side-nav-header"]').exists()
            ).toBe(true);
        });

    });
});
