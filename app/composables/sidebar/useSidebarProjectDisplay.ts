import { policyNumber } from '~~/shared/config/operator-policy';
import { shallowRef, watch, type Ref } from 'vue';
import { liveQuery } from 'dexie';
import type { Project } from '~/db';
import { getDb, getWorkspaceGeneration, type Or3DB } from '~/db/client';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { normalizeProjectData, type ProjectEntry } from '~/utils/projects/normalizeProjectData';
import { matchesSidebarTitle } from '~/utils/sidebar/title-match';

export type SidebarProject = Omit<Project, 'data'> & { data: ProjectEntry[]; pinned: boolean };
type ProjectRow = Project & { pinned: boolean };

// Query only linked records, in small batches. Activity has its own paginated
// family view, so its current page or a search index cap must never hide a project.
async function matchingProjects(db: Or3DB, projects: ProjectRow[], query: string,
    documentsEnabled: boolean, limit: number, current: () => boolean) {
    const results: SidebarProject[] = [];
    for (let start = 0; start < projects.length && current(); start += 25) {
        const group = projects.slice(start, start + 25).map(project => ({
            ...project, data: normalizeProjectData(project.data),
        }));
        const entries = group.flatMap(project => project.data);
        const chats = new Set<string>();
        const docs = new Set<string>();
        for (let offset = 0; offset < entries.length; offset += 100) {
            if (!current()) return [];
            const batch = entries.slice(offset, offset + 100);
            const threads = batch.filter(entry => entry.kind === 'chat').map(entry => entry.id);
            const posts = documentsEnabled ? batch.filter(entry => entry.kind === 'doc').map(entry => entry.id) : [];
            const [rows, documents] = await Promise.all([
                threads.length ? db.threads.bulkGet(threads) : [],
                posts.length ? db.posts.bulkGet(posts) : [],
            ]);
            for (const row of rows) {
                if (row && !row.deleted && matchesSidebarTitle(row.title, query, 'Untitled Chat')) chats.add(row.id);
            }
            for (const row of documents) {
                if (row?.postType === 'doc' && isVisibleWorkspaceItem(row)
                    && matchesSidebarTitle(row.title, query, 'Untitled Document')) docs.add(row.id);
            }
        }
        for (const project of group) {
            const data = project.data.filter(entry =>
                entry.kind === 'doc' ? docs.has(entry.id) : entry.kind === 'chat' && chats.has(entry.id));
            if (data.length || matchesSidebarTitle(project.name, query, 'Untitled Project')) {
                results.push({ ...project, data });
                if (results.length === limit) return results;
            }
        }
    }
    return results;
}

export function useSidebarProjectDisplay(options: {
    sidebarQuery: Ref<string>;
    projects: Ref<ProjectRow[]>;
    documentsEnabled: Ref<boolean>;
}) {
    const displayProjects = shallowRef<SidebarProject[]>([]);
    const limit = policyNumber('workspaceDefaults.navigation.recentProjects', 5) + 1;
    watch([options.projects, () => options.sidebarQuery.value.trim(), options.documentsEnabled],
        ([projects, query, documentsEnabled], _, onCleanup) => {
            if (!query || !projects.length) {
                displayProjects.value = projects.slice(0, limit).map(project => ({
                    ...project, data: normalizeProjectData(project.data),
                }));
                return;
            }
            const db = getDb();
            const generation = getWorkspaceGeneration();
            let active = true;
            const current = () => active && generation === getWorkspaceGeneration();
            let subscription: { unsubscribe(): void } | undefined;
            const timer = setTimeout(() => {
                if (!current()) return;
                subscription = liveQuery(() => matchingProjects(db, projects, query, documentsEnabled, limit, current))
                    .subscribe({
                        next(results) { if (current()) displayProjects.value = results; },
                        error(error) {
                            if (!current()) return;
                            console.warn('[sidebar] Could not search project members', error);
                            displayProjects.value = projects.filter(p => matchesSidebarTitle(p.name, query, 'Untitled Project'))
                                .slice(0, limit).map(project => ({ ...project, data: [] }));
                        },
                    });
            }, 120);
            onCleanup(() => { active = false; clearTimeout(timer); subscription?.unsubscribe(); });
        }, { immediate: true });
    return { displayProjects };
}
