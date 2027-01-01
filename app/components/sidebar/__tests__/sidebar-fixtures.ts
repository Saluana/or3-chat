import { vi } from 'vitest';
import { ref } from 'vue';

export function createSidebarNavigation(id: string, label: string) {
    const defaultMockPages = [
        { id, label, icon: 'pixelarticons:test', order: 100, component: vi.fn() },
        { id: 'test-page-2', label: 'Test Page 2', icon: 'pixelarticons:test2', order: 50, component: vi.fn() },
    ];
    const pages = () => defaultMockPages.map(page => ({ ...page }));
    const mockListSidebarPages = ref(pages());
    const mockActivePageId = ref('sidebar-home');
    const mockSetActivePage = vi.fn().mockResolvedValue(true);

    function resetPages() {
        mockListSidebarPages.value = pages();
        mockActivePageId.value = 'sidebar-home';
        mockSetActivePage.mockResolvedValue(true);
    }

    return { defaultMockPages, mockListSidebarPages, mockActivePageId, mockSetActivePage, resetPages };
}

export function agent(id: string, displayName: string) {
    return { id, displayName, agentKey: 'hermes', profileId: 'default' };
}

export function createSideNavProps() {
    return {
        activeThread: undefined,
        items: [],
        projects: [],
        expandedProjects: [],
        docs: [],
        listHeight: 400,
        activeSections: { projects: true, chats: true, docs: true },
        displayThreads: [],
        displayProjects: [],
        displayDocuments: [],
        sidebarQuery: '',
        activeDocumentIds: [],
        activeThreadIds: [],
        sidebarFooterActions: [],
        resolvedSidebarSections: { top: [], main: [], bottom: [] },
    };
}
