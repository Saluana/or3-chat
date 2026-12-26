import { computed, ref, watch } from 'vue';
import { useEventBus, useEventListener } from '@vueuse/core';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { agentScope } from './useAgentSession';

// Home stays mounted behind Customize. Native storage events only reach other tabs.
const choiceChanged = Symbol('single-agent-choice');
const digest = (...parts: string[]) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(parts))));

/** Only a fingerprint of the choice lives on this device. Resolve it against the current list, never a cached name. */
export function useSingleAgentChoice(placement: () => string, availableIds: () => string[]) {
    const changes = useEventBus<{ key: string; value: string }>(choiceChanged);
    const ids = computed(availableIds);
    const storage = computed(() => ids.value.length ? 'or3:agents:single:' + digest(agentScope(), placement()) : '');
    const saved = ref('');
    const token = (id: string) => digest(storage.value, id);
    const selected = computed(() => saved.value && ids.value.find(id => token(id) === saved.value));

    function restore() {
        saved.value = '';
        if (!storage.value) return;
        try { saved.value = localStorage.getItem(storage.value) ?? ''; }
        catch { /* Storage can be disabled. The picker still works for this visit. */ }
    }
    function choose(id: string) {
        if (!ids.value.includes(id) || !storage.value) return;
        saved.value = token(id);
        let persisted = true;
        try { localStorage.setItem(storage.value, saved.value); }
        catch { persisted = false; }
        changes.emit({ key: storage.value, value: saved.value });
        return persisted;
    }
    watch(storage, restore, { immediate: true, flush: 'sync' });
    changes.on(({ key, value }) => {
        if (key === storage.value) saved.value = value;
    });
    useEventListener('storage', event => {
        if (event.key === storage.value || event.key === null) restore();
    });
    // Pin the sole agent as well. If it is removed, never silently substitute a different one.
    watch([ids, storage], ([list]) => {
        if (!saved.value && list.length === 1) choose(list[0]!);
    }, { immediate: true });
    return { selected, saved, choose, storage };
}
