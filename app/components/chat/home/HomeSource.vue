<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useDocumentVisibility, useEventListener } from '@vueuse/core';
import { subscribeSource } from './widget-source-runtime';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import type { WidgetSource, WidgetPayload, BindingValues } from '~~/shared/workspace-chat-home/source';

const props = defineProps<{
    workspaceId: string; userId: string; id: string; source: WidgetSource; preview: boolean; visible: boolean;
}>();
const emit = defineEmits<{ values: [values: BindingValues | undefined] }>();
function hostname(url: string) { return new URL(url).hostname; }
const domain = computed(() => hostname(props.source.url));
const storageKey = computed(() => 'or3:widget-source:' + JSON.stringify([props.userId, props.workspaceId, props.id]));
const visibility = useDocumentVisibility();
const once = ref(false);
const remembered = ref(false);
const allowed = computed(() => once.value || remembered.value);
const accessError = ref('');
const subscription = shallowRef<ReturnType<typeof subscribeSource>>();
const rows = computed(() => subscription.value?.state.rows ?? []);
watch(() => subscription.value?.state.values, values => emit('values', values));
const busy = computed(() => subscription.value?.state.busy);
const error = computed(() => accessError.value || subscription.value?.state.error);
const digest = ref('');
// New grants follow the exact address across previews and widgets. Legacy
// grants stay widget-specific until the user explicitly opts in again.
const grantKey = computed(() => 'or3:source-access:' + JSON.stringify([props.userId, props.workspaceId, digest.value]));
function restore() {
    try {
        const grant = localStorage.getItem(grantKey.value);
        remembered.value = !!digest.value && (grant === 'allow' ||
            (grant === null && localStorage.getItem(storageKey.value) === digest.value));
    } catch { remembered.value = false; }
}
watch([storageKey, () => props.source.url], async ([, url], _, cleanup) => {
    once.value = remembered.value = false;
    digest.value = '';
    accessError.value = '';
    let stale = false;
    cleanup(() => { stale = true; });
    try {
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
        if (stale) return;
        digest.value = Array.from(new Uint8Array(bytes)).join('-');
        restore();
    } catch {
        if (!stale) accessError.value = 'Use a secure connection to remember this source.';
    }
}, { immediate: true });
useEventListener('storage', restore);
useEventListener(window, 'or3-widget-access', restore);
function permit(choice: 'once' | 'always' | 'disconnect') {
    accessError.value = '';
    once.value = choice === 'once';
    if (once.value || (choice === 'disconnect' && !remembered.value)) return;
    if (!digest.value) return;
    try {
        // A revocation also overrides old widget-specific approvals for this URL.
        localStorage.setItem(grantKey.value, choice === 'always' ? 'allow' : 'revoked');
        window.dispatchEvent(new Event('or3-widget-access'));
    } catch { accessError.value = 'Could not change access in this browser.'; }
}
watch([allowed, storageKey, () => JSON.stringify(props.source), () => props.preview], ([permitted, key, spec], _, cleanup) => {
    if (!permitted) return;
    const { workspaceId, userId, id, source, preview } = props;
    const shared = subscribeSource(JSON.stringify([key, spec]), async signal => {
        restore();
        if (!allowed.value) throw Error('Access revoked');
        const result = await $fetch<WidgetPayload, string>('/api/workspaces/home-source', {
            method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { workspaceId, userId, id, source, preview }, signal, retry: 0,
        });
        return result;
    });
    subscription.value = shared;
    const stop = watch([() => props.visible, visibility], ([shown, documentState]) => {
        shared.visible(shown && documentState === 'visible');
    }, { immediate: true });
    cleanup(() => {
        stop();
        shared.dispose();
        subscription.value = undefined;
    });
});
</script>

<template>
    <div class="min-w-0 text-sm">
        <div v-if="!allowed" class="space-y-2">
            <p>Allow OR3 to read <strong>{{ domain }}</strong> every 15 minutes while visible?</p>
            <p class="break-all text-xs opacity-75" dir="ltr">{{ source.url }}</p>
            <p v-if="preview" class="text-xs">Publishing shares this address with your workspace. Access stays personal.</p>
            <div class="flex flex-wrap gap-2">
                <UButton size="xs" variant="soft" @click="permit('once')">Allow once</UButton>
                <UButton size="xs" variant="soft" :disabled="!digest" @click="permit('always')">Always allow</UButton>
            </div>
        </div>
        <template v-else>
            <p v-if="busy && !rows.length" role="status">Loading…</p>
            <ul v-if="!source.bindings" class="m-0 list-none divide-y divide-default p-0">
                <li v-for="(row, i) in rows" :key="i" class="py-2 [overflow-wrap:anywhere]">
                    <a v-if="row.link" :href="row.link" target="_blank" rel="noopener noreferrer" class="font-medium underline underline-offset-2 hover:text-primary">
                        {{ row.title }} <small class="text-muted">{{ hostname(row.link) }}</small>
                    </a>
                    <span v-else>{{ row.title }}</span>
                    <small v-if="row.detail" class="block text-muted">{{ row.detail }}</small>
                </li>
            </ul>
            <div class="flex flex-wrap items-center justify-between gap-1 text-xs text-muted">
                <span class="break-all">{{ domain }}</span>
                <UButton size="xs" variant="ghost" color="neutral" @click="permit('disconnect')">Disconnect</UButton>
            </div>
        </template>
        <p v-if="error" role="status" class="text-xs">{{ error }}
            <UButton v-if="allowed" size="xs" variant="ghost" @click="subscription?.retry()">Retry</UButton>
        </p>
    </div>
</template>
