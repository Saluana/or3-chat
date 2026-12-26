import { computed, onScopeDispose, reactive, watch, type InjectionKey } from 'vue';
import { useDocumentVisibility, useSessionStorage } from '@vueuse/core';
import { activeChatRuns } from '~/state/chatActivity';
import { useHooks } from '~/core/hooks/useHooks';
import type { WorkspaceResource, WorkspaceTabStatus } from '~/core/workspace-tabs/types';
import type { useWorkspaceTabs } from './useWorkspaceTabs';

type Result = 'unread' | 'error';
export const resourceStatusKey: InjectionKey<(resource: WorkspaceResource) => WorkspaceTabStatus | 'open'> =
    Symbol('workspace-resource-status');

export function useWorkspaceActivity(
    tabs: ReturnType<typeof useWorkspaceTabs>,
    workspace: () => string | null,
    user: () => string,
    focusedThread: () => string | undefined,
    tabsEnabled: () => boolean
) {
    const hooks = useHooks();
    const visibility = useDocumentVisibility();
    const viewing = computed(() => visibility.value === 'visible' ? focusedThread() : undefined);
    const scope = computed(() => JSON.stringify([workspace() ?? 'local', user()]));
    const results = useSessionStorage<Record<string, unknown>>(
        computed(() => 'or3:chat-activity:' + scope.value), {}, { writeDefaults: false }
    );
    const approvals = reactive(new Map<string, string>());
    watch(scope, () => approvals.clear());

    function finish(id: string | undefined, status: Result) {
        if (id && id !== viewing.value) results.value[id] = status;
    }
    watch([viewing, scope], ([id]) => {
        if (id) delete results.value[id];
    }, { immediate: true });

    onScopeDispose(hooks.on('ai.tool.approval:action:changed', event => {
        if (event.workspaceId !== (workspace() ?? 'local')) return;
        if (event.state === 'waiting') approvals.set(event.approvalId, event.threadId);
        else approvals.delete(event.approvalId);
    }));
    onScopeDispose(hooks.on('ai.chat.job:action:finished', event => {
        if (event.workspaceId !== (workspace() ?? 'local')) return;
        if (event.status !== 'aborted') finish(event.threadId, event.status === 'error' ? 'error' : 'unread');
    }));
    onScopeDispose(hooks.on('ai.chat.stream:action:complete', event => {
        if (!event.workspaceId || event.workspaceId === (workspace() ?? 'local')) finish(event.threadId, 'unread');
    }));
    onScopeDispose(hooks.on('ai.chat.stream:action:error', event => {
        if (!event.aborted) finish(event.threadId, 'error');
    }));

    const runs = computed(() => [...activeChatRuns.values()].filter(run =>
        (run.workspaceId ?? 'local') === (workspace() ?? 'local') && run.userId === user()));
    const startingThreads = computed(() => new Set(runs.value.filter(run => run.starting).map(run => run.threadId)));
    const threads = computed(() => {
        const map = new Map<string, WorkspaceTabStatus | 'open'>();
        for (const [id, result] of Object.entries(results.value)) {
            if (result === 'unread' || result === 'error') map.set(id, result);
        }
        if (tabsEnabled()) for (const tab of tabs.tabs.value) {
            const resource = tab.resource;
            if (resource.kind !== 'chat' || !resource.threadId) continue;
            if (tabs.statusByTabId.value.get(tab.id) === 'streaming') map.set(resource.threadId, 'streaming');
            else if (!map.has(resource.threadId)) map.set(resource.threadId, 'open');
        }
        for (const run of runs.value) map.set(run.threadId, 'streaming');
        for (const id of approvals.values()) map.set(id, 'attention');
        return map;
    });
    const statusByTabId = computed(() => {
        const statuses = new Map(tabs.statusByTabId.value);
        for (const tab of tabs.tabs.value) {
            const resource = tab.resource;
            if (resource.kind !== 'chat' || !resource.threadId) continue;
            const status = threads.value.get(resource.threadId);
            if (status && status !== 'open' && statuses.get(tab.id) !== 'loading') statuses.set(tab.id, status);
        }
        return statuses;
    });
    function resourceStatus(resource: WorkspaceResource) {
        if (resource.kind === 'chat' && resource.threadId) return threads.value.get(resource.threadId) ?? 'idle';
        if (resource.kind === 'document' && tabsEnabled() && tabs.tabs.value.some(tab =>
            tab.resource.kind === 'document' && tab.resource.documentId === resource.documentId)) return 'open';
        return 'idle';
    }
    return { statusByTabId, resourceStatus, startingThreads };
}
