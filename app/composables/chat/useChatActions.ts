import { computed, shallowReactive } from 'vue';
import { useThreadCompaction } from './useThreadCompaction';

type Action = 'retry' | 'revision' | 'continue';

export function useChatActions(
    thread: () => string | undefined,
    blocked: () => boolean
) {
    const pending = shallowReactive(new Map<string | undefined, Action>());
    const current = computed(() => pending.get(thread()));
    const retryPending = computed(() => current.value === 'retry');
    const actionPending = computed(() => !!current.value);
    function bindCompaction(
        options: Omit<Parameters<typeof useThreadCompaction>[0], 'isBusy'>
    ) {
        const isBusy = () => blocked() || actionPending.value;
        const compaction = useThreadCompaction({ ...options, isBusy });
        const busy = computed(() => isBusy() || compaction.active.value);
        function begin(action: Action) {
            if (busy.value) return;
            const id = thread();
            pending.set(id, action);
            return () => pending.delete(id);
        }
        return { compaction, busy, begin };
    }
    return { retryPending, actionPending, bindCompaction };
}
