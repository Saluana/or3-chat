import { shallowRef, ref, watch } from 'vue';
import { liveQuery } from 'dexie';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { captureChatMediaScope } from '~/utils/chat/media-scope';
import { parseToolResultArtifact, readToolResultStorage } from '~~/shared/chat/tool-result-artifact';

export function useSavedConnectorResult(card: () => ToolCardContext) {
    const result = shallowRef<unknown>(null);
    const unavailable = ref(false);
    watch(() => card().result, (value, _previous, onCleanup) => {
        unavailable.value = false;
        if (typeof value !== 'string' || !parseToolResultArtifact(value)) {
            result.value = value;
            return;
        }
        result.value = null;
        const scope = captureChatMediaScope(undefined, card().signal);
        // Missing chunks may arrive later. Remounts and this subscription only read local data.
        const subscription = liveQuery(() => readToolResultStorage(value, id => scope.db.kv.get(id)).catch(() => null))
            .subscribe({
                next: saved => {
                    try { scope.assertCurrent(); } catch { return; }
                    unavailable.value = saved === null;
                    result.value = saved;
                },
                error: () => { unavailable.value = true; },
            });
        onCleanup(() => subscription.unsubscribe());
    }, { immediate: true });
    return { result, unavailable };
}
