import { onMounted, onBeforeUnmount, shallowRef, watch } from 'vue';
import { liveQuery } from 'dexie';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { subscribeActiveWorkspaceDb } from '~/db/client';
import { captureChatMediaScope } from '~/utils/chat/media-scope';
import type { ToolCardMessage } from '~/utils/chat/tool-card-context';
import type { ToolCallInfo } from '~/utils/chat/uiMessages';
import { DELEGATE_CHAT_TOOL } from '~~/shared/chat/delegation';
import { matchesToolResultStorage, parseToolResultArtifact, readToolResultStorage } from '~~/shared/chat/tool-result-artifact';

// Keep child answers out of reactive display state. Only the parent model needs them.
function summary(name: string, value: string) {
    const data = JSON.parse(value);
    if (name === 'search_models' && Array.isArray(data?.models))
        return data.models.map(({ id }: { id: string }) => id).join('\n') || 'No matching models available.';
    if (!Array.isArray(data?.results)) return;
    return JSON.stringify({ results: data.results.map(({ index, status, error, code, executionUncertain }: Record<string, unknown>) =>
        ({ index, status, code: code === 'workspace_model_unavailable' ? code : undefined, error: typeof error === 'string' ? 'failed' : undefined, executionUncertain })) });
}

export function useDelegationResults(message: () => ToolCardMessage, calls: () => ToolCallInfo[]) {
    const resolved = shallowRef(new Map<string, string>());
    let stopWorkspace: (() => void) | undefined;
    let stopRead: (() => void) | undefined;
    function invalidate() {
        stopRead?.();
        resolved.value = new Map();
    }
    onBeforeUnmount(() => { invalidate(); stopWorkspace?.(); });
    onMounted(() => {
        const scope = captureChatMediaScope();
        stopWorkspace = subscribeActiveWorkspaceDb(invalidate);
        watch(getCachedSessionContext, () => {
            try { scope.assertCurrent(); } catch { invalidate(); }
        }, { deep: true });
        const retained = () => calls().flatMap(({ id, name, status, result, delegation }) =>
            id && status === 'complete' && result && parseToolResultArtifact(result) &&
            (name === 'search_models' || (name === DELEGATE_CHAT_TOOL && !delegation))
                ? [{ id, name, result }] : []);
        stopRead = watch(() => JSON.stringify([message().id, message().sourceThreadId, retained()]), (_, __, cleanup) => {
            resolved.value = new Map();
            const { id: parentAssistantId, sourceThreadId } = message();
            const pending = retained();
            if (!pending.length) return;
            let active = true;
            const subscription = liveQuery(async () => {
                const values = new Map<string, string>();
                const parent = await scope.db.messages.get(parentAssistantId);
                if (!parent || parent.deleted || parent.role !== 'assistant' ||
                    (sourceThreadId && sourceThreadId !== parent.thread_id)) return values;
                for (const call of pending) {
                    const reference = call.result;
                    const threadId = parent.thread_id;
                    if (parseToolResultArtifact(reference)?.threadId !== threadId) continue;
                    try {
                        const value = await readToolResultStorage(reference, id => scope.db.kv.get(id));
                        if (!matchesToolResultStorage(reference, value, { threadId, parentAssistantId, callId: call.id })) continue;
                        const text = summary(call.name, value);
                        if (text) values.set(call.id + ':' + reference, text);
                    } catch { /* Missing chunks may arrive in a later sync. */ }
                }
                return values;
            }).subscribe({
                next(values) {
                    if (!active) return;
                    try { scope.assertCurrent(); resolved.value = values; } catch { invalidate(); }
                },
                error() { if (active) resolved.value = new Map(); },
            });
            cleanup(() => { active = false; subscription.unsubscribe(); });
        }, { immediate: true });
    });
    return resolved;
}
