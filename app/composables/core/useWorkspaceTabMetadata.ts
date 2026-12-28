import { computed, getCurrentScope, onScopeDispose, shallowRef, watch } from 'vue';
import { liveQuery, type Subscription } from 'dexie';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { AGENT_PANE } from '~/composables/agents/useAgentNavigation';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { CLOUD_PANE, useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { agentName } from '~~/shared/agents/names';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';
import { getCanonicalResourceKey } from '~/core/workspace-tabs/resource-key';

export interface WorkspaceTabMetadata {
    title: string;
    fullTitle: string;
    icon?: string;
    image?: string;
}

interface TabBinding {
    tabs: () => readonly WorkspaceTab[];
    updateCachedTitle: (tabId: string, title: string) => void;
}

function fallbackTitle(tab: WorkspaceTab): string {
    if (tab.resource.kind === 'chat') return 'New chat';
    if (tab.resource.kind === 'document') return 'Untitled document';
    return tab.resource.appId;
}

/** One live DB read for the open resources. App labels and cached titles are UI inputs only. */
export function useWorkspaceTabMetadata(binding?: TabBinding) {
    const { getPaneApp } = usePaneApps();
    const workspaceGeneration = shallowRef(getWorkspaceGeneration());
    const manualTabs = shallowRef<readonly WorkspaceTab[]>([]);
    const tabs = binding?.tabs ?? (() => manualTabs.value);
    const storedTitles = shallowRef(new Map<string, string>());
    const observe = !!getCurrentScope() && typeof window !== 'undefined';
    let requestGeneration = 0;
    let subscription: Subscription | undefined;
    let settleRefresh: (() => void) | undefined;
    let disposed = false;

    function stopObservation(): void {
        requestGeneration++;
        subscription?.unsubscribe();
        subscription = undefined;
        settleRefresh?.();
        settleRefresh = undefined;
    }

    function synchronizeScope(): void {
        const current = getWorkspaceGeneration();
        if (current === workspaceGeneration.value) return;
        stopObservation();
        manualTabs.value = [];
        storedTitles.value = new Map();
        workspaceGeneration.value = current;
    }

    if (getCurrentScope()) {
        const stopWorkspace = observe ? subscribeActiveWorkspaceDb(synchronizeScope) : undefined;
        onScopeDispose(() => {
            disposed = true;
            stopWorkspace?.();
            stopObservation();
            manualTabs.value = [];
            storedTitles.value = new Map();
        });
    }

    async function refresh(openTabs: readonly WorkspaceTab[]): Promise<void> {
        if (disposed) return;
        synchronizeScope();
        stopObservation();
        const generation = requestGeneration;
        const threadIds = new Set<string>();
        const documentIds = new Set<string>();
        for (const { resource } of openTabs) {
            if (resource.kind === 'chat' && resource.threadId) threadIds.add(resource.threadId);
            if (resource.kind === 'document') documentIds.add(resource.documentId);
        }

        const db = getDb();
        const readTitles = async () => {
            const [threads, documents] = await Promise.all([
                threadIds.size ? db.threads.bulkGet([...threadIds]) : [],
                documentIds.size ? db.posts.bulkGet([...documentIds]) : [],
            ]);
            const titles = new Map<string, string>();
            for (const row of threads) {
                if (!row || row.deleted || typeof row.title !== 'string') continue;
                const key = getCanonicalResourceKey({ kind: 'chat', threadId: row.id });
                if (key) titles.set(key, row.title.trim());
            }
            for (const row of documents) {
                if (!row || row.deleted || row.postType !== 'doc' || typeof row.title !== 'string') continue;
                const key = getCanonicalResourceKey({ kind: 'document', documentId: row.id });
                if (key) titles.set(key, row.title.trim());
            }
            return titles;
        };
        const apply = (titles: Map<string, string>) => {
            synchronizeScope();
            if (disposed || generation !== requestGeneration) return;
            if (!binding) manualTabs.value = openTabs;
            storedTitles.value = titles;
        };

        if (observe && (threadIds.size || documentIds.size)) {
            // Local edits, sync and sibling windows invalidate the same observation.
            await new Promise<void>((resolve, reject) => {
                settleRefresh = resolve;
                subscription = liveQuery(readTitles).subscribe({
                    next(titles) {
                        if (generation !== requestGeneration) return;
                        settleRefresh = undefined;
                        apply(titles);
                        resolve();
                    },
                    error(error) {
                        if (generation !== requestGeneration) return;
                        settleRefresh = undefined;
                        reject(error);
                    },
                });
            });
        } else {
            apply(await readTitles());
        }
    }

    function titleFor(tab: WorkspaceTab): WorkspaceTabMetadata {
        synchronizeScope();
        const fallback = tab.cachedTitle || fallbackTitle(tab);
        if (tab.resource.kind === 'app') {
            const app = getPaneApp(tab.resource.appId);
            const cloudName = tab.resource.appId === CLOUD_PANE && tab.resource.recordId && useCloudAgents().agent(tab.resource.recordId)?.name;
            if (cloudName) return { title: cloudName, fullTitle: cloudName, icon: app?.icon };
            const threadId = tab.resource.appId === AGENT_PANE && tab.resource.recordId;
            if (threadId) {
                const session = useAgentSession();
                const thread = session.state.threads.find(t => t.id === threadId);
                const binding = session.bindingFor(threadId);
                const name = binding ? agentName(binding) : 'Agent';
                const title = thread?.title && thread.title !== 'New chat' ? thread.title : name;
                return { title, fullTitle: title === name ? name : name + ' · ' + title, icon: app?.icon };
            }
            const custom = tab.cachedTitle.trim();
            const title = custom && custom !== tab.resource.appId ? custom : app?.label || fallback;
            return { title, fullTitle: title, icon: app?.icon, image: app?.image };
        }
        const key = getCanonicalResourceKey(tab.resource, tab.id);
        const title = (key && storedTitles.value.get(key)) || fallback;
        return { title, fullTitle: title };
    }

    const metadata = computed(() => new Map(tabs().map(tab => [tab.id, titleFor(tab)])));
    if (binding) {
        // Cached-title writes replace the tabs array. Only a different set of
        // stored resources or DB generation needs a new Dexie subscription.
        const resourceSignature = () => JSON.stringify(tabs()
            .filter(({ resource }) => resource.kind === 'document' || (resource.kind === 'chat' && resource.threadId))
            .map(tab => [tab.id, getCanonicalResourceKey(tab.resource, tab.id)])
            .sort());
        watch([() => workspaceGeneration.value, resourceSignature], () => {
            void refresh(tabs()).catch(error => console.warn('[workspace-tabs] Failed to refresh tab titles', error));
        }, { immediate: true });
        watch(metadata, values => {
            for (const tab of tabs()) {
                // Agent conversation titles belong only in the encrypted connector journal.
                if (tab.resource.kind === 'app' && tab.resource.appId === AGENT_PANE) continue;
                const title = values.get(tab.id)?.title;
                if (title && title !== tab.cachedTitle) binding.updateCachedTitle(tab.id, title);
            }
        }, { immediate: true });
    }

    return { get metadata() { return metadata.value; }, refresh, titleFor };
}
