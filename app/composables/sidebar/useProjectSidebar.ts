import { useState } from '#imports';
import { setActiveSidebarPage } from './useActiveSidebarPage';

/** Project navigation belongs to the sidebar; chat ownership is independent. */
export function useProjectSidebar() {
    const projectId = useState<string>('or3-sidebar-project-id', () => '');
    const returnTo = useState<'home' | 'projects'>(
        'or3-sidebar-project-return',
        () => 'home',
    );
    const settingsRequest = useState<string | null>('or3-sidebar-project-settings-request', () => null);
    const navigationGeneration = useState<number>('or3-sidebar-project-navigation-generation', () => 0);

    async function openProjectSidebar(
        id: string,
        from: 'home' | 'projects' = 'home',
        section?: 'Settings',
    ) {
        const generation = ++navigationGeneration.value;
        const previous = projectId.value;
        const previousReturn = returnTo.value;
        projectId.value = id;
        returnTo.value = from;
        const activated = await setActiveSidebarPage('sidebar-projects-home');
        // A superseded sidebar transition must not roll back a newer project
        // selection made through another consumer of this shared state.
        if (generation !== navigationGeneration.value) return;
        if (!activated) {
            projectId.value = previous;
            returnTo.value = previousReturn;
            throw new Error('Projects is unavailable in this workspace.');
        }
        if (section === 'Settings' && projectId.value === id) settingsRequest.value = id;
    }

    async function openProjectsSidebar() {
        const generation = ++navigationGeneration.value;
        const previous = projectId.value;
        projectId.value = '';
        const activated = await setActiveSidebarPage('sidebar-projects-home');
        if (generation !== navigationGeneration.value) return true;
        if (!activated) {
            projectId.value = previous;
            throw new Error('Projects is unavailable in this workspace.');
        }
        return true;
    }

    // The project list and project detail share one sidebar page. Remember
    // only the navigation target in this browser tab, scoped to its database.
    const initialized = useState<boolean>('or3-sidebar-project-restored', () => false);
    function syncProjectLocation(database: string) {
        if (!import.meta.client || !database) return;
        const key = 'or3:sidebar-project:' + database;
        const restore = !initialized.value && !navigationGeneration.value && !projectId.value;
        initialized.value = true;
        try {
            if (restore && performance.getEntriesByType('navigation').some(entry =>
                (entry as PerformanceNavigationTiming).type === 'reload')) {
                const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') as { id?: unknown; from?: unknown } | null;
                if (typeof saved?.id === 'string' && saved.id) {
                    returnTo.value = saved.from === 'projects' ? 'projects' : 'home';
                    projectId.value = saved.id;
                }
            }
            if (projectId.value) sessionStorage.setItem(key, JSON.stringify({ id: projectId.value, from: returnTo.value }));
            else sessionStorage.removeItem(key);
        } catch { /* Sidebar navigation also works without session storage. */ }
    }

    return { projectId, returnTo, settingsRequest, openProjectSidebar, openProjectsSidebar, syncProjectLocation };
}
