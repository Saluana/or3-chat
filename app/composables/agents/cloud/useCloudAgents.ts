/** The one set of cloud agents of this page, and where its screens open. */
import { computed, ref, shallowRef } from 'vue';
import { subscribeActiveWorkspaceDb, getActiveWorkspaceId } from '~/db/client';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { CLOUD_REQUEST_TIMEOUT, createCloudAgents, type CloudAgents } from './cloudAgents';

export const CLOUD_PANE = 'or3-cloud-agents';
export const CLOUD_WRITE_HEADERS = { 'x-or3-agents-intent': 'link', 'x-or3-cloud-intent': 'mutation' };
const shared = shallowRef<CloudAgents | null>(null);
/** The chat to start writing in. Its pane puts the cursor there, then clears this. */
export const startWriting = ref<string>();

/** Only for somebody signed in, and never for a workspace that isn't open yet. */
function scope() {
    const user = getLocalWorkspaceSession()?.user?.id;
    const workspace = getActiveWorkspaceId();
    return user && workspace ? `${user}|${workspace}` : null;
}
function storage(kind: 'localStorage' | 'sessionStorage') {
    try {
        return window[kind];
    } catch {
        return undefined;
    }
}

function start(): CloudAgents {
    const cloud = createCloudAgents({
        request: (method, path, body, signal) => $fetch<unknown>(`/api/agents/cloud${path}`, {
            method, signal, cache: 'no-store', retry: 0, timeout: CLOUD_REQUEST_TIMEOUT,
            headers: { 'x-or3-inbox-version': '2', 'x-or3-muse-recovery': '1', 'x-or3-agent-tools': '1', 'x-or3-reply-files': '1', ...(method === 'GET' ? {} : CLOUD_WRITE_HEADERS) },
            ...(method !== 'GET' && { body: body ?? {} }),
        }),
        scope,
        newId: createRuntimeUuid,
        drafts: storage('localStorage'),
        codes: storage('sessionStorage'),
    });
    let owner = scope();
    const check = () => {
        const next = scope();
        if (next === owner) return;
        owner = next;
        cloud.reset();
        if (next && wanted) void cloud.load();
    };
    subscribeActiveWorkspaceDb(check);
    window.addEventListener('or3:auth-session-changed', check);
    return cloud;
}

/** Whether Agents is on, as the plugin last said. A new account or workspace is then read at once. */
let wanted = false;
export function wantCloudAgents(on: boolean) {
    if (on === wanted) return;
    wanted = on;
    if (on) void useCloudAgents().load();
    else shared.value?.reset();
}

export const useCloudAgents = (): CloudAgents => (shared.value ??= start());
/** For tests. */
export function setCloudAgents(next: CloudAgents | null) { shared.value = next; }

/** There is something to show: agents to talk to, or ones that may be added. */
export const useCloudOffered = () => computed(() => {
    const state = shared.value?.state;
    return !!state && (state.agents.length > 0 || state.providers.length > 0);
});

export async function openCloudChat(id: string, write = false): Promise<boolean> {
    const cloud = useCloudAgents();
    const { epoch } = cloud;
    startWriting.value = write ? id : undefined;
    const { ensurePaletteHostContext } = await import('~/composables/search/useCommandPalette');
    const host = await ensurePaletteHostContext();
    if (epoch !== cloud.epoch) return true;
    return (await host?.openPaneApp(CLOUD_PANE, id, 'active'))?.ok === true;
}
