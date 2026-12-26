<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useDocumentVisibility, useEventListener } from '@vueuse/core';
import { discardSourceGrant, subscribeSource } from './widget-source-runtime';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { alertSignature, hasPreference, alertsEnabled, evaluateAlert, selectedOption, widgetStorage } from './widget-alert-state';
import { sourceAddress, type WidgetSource, type WidgetPayload, type BindingValues } from '~~/shared/workspace-chat-home/source';

const props = defineProps<{
    workspaceId: string; userId: string; id: string; source: WidgetSource; preview: boolean; visible: boolean; background?: boolean;
}>();
const emit = defineEmits<{ values: [values: BindingValues | undefined]; alert: [] }>();
function hostname(url: string) { return new URL(url).hostname; }
const domain = computed(() => hostname(props.source.url));
const storageKey = computed(() => widgetStorage(props.userId, props.workspaceId, props.id));
const option = ref(0);
const minutes = computed(() => props.source.refreshMinutes ?? 15);
const address = computed(() => sourceAddress(props.source, option.value)!);
const alerts = ref(false);
const desktopSupported = typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function';
const desktop = ref(false);
async function toggleDesktop() {
    const key = storageKey.value;
    const signature = alertSignature(props.source, option.value);
    try {
        if (desktop.value) localStorage.removeItem(key + ':desktop');
        else {
            if (await Notification.requestPermission() !== 'granted') {
                accessError.value = 'Desktop notifications are blocked. Alerts still appear in OR3.';
                return;
            }
            if (storageKey.value !== key || !alerts.value || !remembered.value ||
                alertSignature(props.source, option.value) !== signature || !alertsEnabled(key, props.source, option.value)) return;
            localStorage.setItem(key + ':desktop', signature);
        }
        window.dispatchEvent(new Event('or3-widget-options'));
    } catch { accessError.value = 'Desktop notifications are unavailable.'; }
}
const rule = computed(() => props.source.alert);
function preferences() {
    if (props.preview) return;
    option.value = selectedOption(storageKey.value, props.source);
    alerts.value = alertsEnabled(storageKey.value, props.source, option.value);
    try {
        desktop.value = desktopSupported && alerts.value && Notification.permission === 'granted' &&
            hasPreference(storageKey.value + ':desktop', props.source, option.value);
    } catch { desktop.value = false; }
}
// Moving an existing alert to a new option still requires an exact
// address grant. Discard the baseline so changing cities can't fire it.
function changeOptions(index: number, enable = alerts.value) {
    if (props.preview) { option.value = index; return; }
    const key = storageKey.value;
    try {
        const selected = props.source.parameter?.options[index];
        const signature = alertSignature(props.source, index);
        localStorage.removeItem(key + ':sample');
        if (enable && desktop.value) localStorage.setItem(key + ':desktop', signature);
        else localStorage.removeItem(key + ':desktop');
        if (enable) localStorage.setItem(key + ':alerts', signature);
        else localStorage.removeItem(key + ':alerts');
        if (selected) localStorage.setItem(key + ':option', JSON.stringify(selected));
        window.dispatchEvent(new Event('or3-widget-options'));
    } catch { accessError.value = 'Could not save widget settings.'; }
}
watch([storageKey, () => JSON.stringify(props.source), () => props.preview], () => {
    if (props.preview) {
        option.value = selectedOption(storageKey.value, props.source);
        alerts.value = desktop.value = false;
    } else preferences();
}, { immediate: true });
useEventListener('storage', preferences);
useEventListener(window, 'or3-widget-options', preferences);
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
const checking = ref(true);
// New grants follow the exact address across previews and widgets. Legacy
// grants stay widget-specific until the user explicitly opts in again.
const grantKey = computed(() => 'or3:source-access:' + JSON.stringify([props.userId, props.workspaceId, digest.value]));
function restore() {
    try {
        const grant = localStorage.getItem(grantKey.value);
        remembered.value = !!digest.value && (grant === 'allow' ||
            (grant === null && localStorage.getItem(storageKey.value) === digest.value));
    } catch { remembered.value = false; }
    if (digest.value && !remembered.value) {
        discardSourceGrant(grantKey.value);
    }
}
const permission = computed(() => props.source.imageHost || minutes.value !== 15
    ? JSON.stringify([address.value, props.source.imageHost, minutes.value]) : address.value);
watch([storageKey, permission], async ([, url], _, cleanup) => {
    checking.value = true;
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
    } finally { if (!stale) checking.value = false; }
}, { immediate: true });
function revoke() {
    once.value = false;
    if (alerts.value) changeOptions(option.value, false);
}
useEventListener('storage', event => {
    if (event.key !== null && event.key !== grantKey.value && event.key !== storageKey.value) return;
    if (event.key === null || (event.key === grantKey.value && event.newValue !== 'allow')) revoke();
    restore();
});
useEventListener(window, 'or3-widget-access', (event: Event) => {
    if ((event as CustomEvent).detail === grantKey.value) revoke();
    restore();
});
function permit(choice: 'once' | 'always' | 'disconnect') {
    accessError.value = '';
    once.value = choice === 'once';
    if (once.value || (choice === 'disconnect' && !remembered.value)) return;
    if (!digest.value) return;
    try {
        // A revocation also overrides old widget-specific approvals for this URL.
        localStorage.setItem(grantKey.value, choice === 'always' ? 'allow' : 'revoked');
        window.dispatchEvent(new CustomEvent('or3-widget-access', {
            detail: choice === 'disconnect' ? grantKey.value : undefined,
        }));
    } catch { accessError.value = 'Could not change access in this browser.'; }
}
watch(() => subscription.value?.state.values, values => {
    if (!props.background || !remembered.value || !alerts.value || !rule.value || !values) return;
    const key = storageKey.value + ':sample';
    try {
        const result = evaluateAlert(rule.value, values[':' + rule.value.path]?.[0], localStorage.getItem(key));
        if (!result || !alertsEnabled(storageKey.value, props.source, option.value)) return;
        localStorage.setItem(key, result.sample);
        if (result.notify) {
            emit('alert');
            if (desktop.value && Notification.permission === 'granted') {
                new Notification('OR3 Home alert', { body: 'A widget on ' + domain.value + ' triggered an alert.', tag: props.id });
            }
        }
    } catch { /* Storage unavailable. Never send untracked notifications. */ }
});
watch([allowed, storageKey, () => JSON.stringify(props.source), () => props.preview, remembered, option, alerts], ([permitted, key, spec], _, cleanup) => {
    if (!permitted || (props.background && (!alerts.value || !remembered.value))) return;
    const selected = option.value;
    const { workspaceId, userId, id, source, preview } = props;
    const shared = subscribeSource(JSON.stringify([key, spec, preview, selected]), async signal => {
        restore();
        if (!allowed.value || (props.background && !alertsEnabled(key, source, selected))) throw Error('Access revoked');
        const result = await $fetch<WidgetPayload, string>('/api/workspaces/home-source', {
            method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { workspaceId, userId, id, source, preview, ...(source.parameter && { option: selected }) }, signal, retry: 0,
        });
        return result;
    }, remembered.value ? grantKey.value : undefined, minutes.value);
    subscription.value = shared;
    const stop = watch([() => props.visible, visibility], ([shown, documentState]) => {
        shared.visible(!!props.background || (shown && documentState === 'visible'));
    }, { immediate: true });
    cleanup(() => {
        stop();
        shared.dispose();
        subscription.value = undefined;
    });
});
</script>

<template>
    <div v-if="!background" class="min-w-0 text-sm" :data-widget-pending="checking || busy && !rows.length && !subscription?.state.values || undefined">
        <label v-if="source.parameter" class="flex items-center gap-2 text-xs">
            {{ source.parameter.label }}
            <select :value="option" class="rounded border px-2 py-1" @change="changeOptions(Number(($event.target as HTMLSelectElement).value))">
                <option v-for="(name, i) in source.parameter.options" :key="i" :value="i">{{ name }}</option>
            </select>
        </label>
        <p v-if="alerts && !remembered && !checking" role="status" class="text-xs">Alerts paused. Choose Always allow for this address to resume.</p>
        <div v-if="!allowed" v-show="!checking" class="space-y-2">
            <p>Allow OR3 to read <strong>{{ domain }}</strong> every {{ minutes === 1 ? 'minute' : minutes + ' minutes' }} while visible?</p>
            <p class="break-all text-xs opacity-75" dir="ltr">{{ address }}</p>
            <p v-if="source.imageHost" class="text-xs">Includes images from {{ source.imageHost }}.</p>
            <p v-if="preview" class="text-xs">Publishing shares this address with your workspace. Access stays personal.</p>
            <div class="flex flex-wrap gap-2">
                <UButton size="xs" variant="soft" @click="permit('once')">Allow once</UButton>
                <UButton size="xs" variant="soft" :disabled="!digest" @click="permit('always')">Always allow</UButton>
            </div>
        </div>
        <template v-else>
            <p v-if="busy && !rows.length && !subscription?.state.values" role="status" class="or3-loading-delay">Loading…</p>
            <ul v-if="!source.bindings" class="m-0 list-none divide-y divide-default p-0">
                <li v-for="(row, i) in rows" :key="i" class="py-2 [overflow-wrap:anywhere]">
                    <a v-if="row.link" :href="row.link" target="_blank" rel="noopener noreferrer" class="font-medium underline underline-offset-2 hover:text-primary">
                        {{ row.title }} <small class="text-muted">{{ hostname(row.link) }}</small>
                    </a>
                    <span v-else>{{ row.title }}</span>
                    <small v-if="row.detail" class="block text-muted">{{ row.detail }}</small>
                </li>
            </ul>
            <UButton v-if="alerts && once && !remembered" size="xs" variant="soft" :disabled="!digest" @click="permit('always')">Always allow</UButton>
            <label v-if="rule && !preview && remembered" class="flex items-center gap-2 text-xs">
                <input type="checkbox" :checked="alerts" @change="changeOptions(option, !alerts)">
                Notify when {{ rule.path }} {{ rule.when === 'change' ? 'changes' : 'goes ' + rule.when + ' ' + rule.value }}
                · Check every {{ minutes }} min while OR3 is open
            </label>
            <UButton v-if="desktopSupported && alerts && remembered && !preview" size="xs" variant="ghost"
                :aria-pressed="desktop" @click="toggleDesktop">
                {{ desktop ? 'Disable desktop notifications' : 'Enable desktop notifications' }}
            </UButton>
            <div class="flex flex-wrap items-center justify-between gap-1 text-xs text-muted">
                <span class="break-all">{{ domain }}</span>
                <UButton size="xs" variant="ghost" color="neutral" @click="permit('disconnect')">{{ remembered ? 'Disconnect all using this address' : 'Disconnect' }}</UButton>
            </div>
        </template>
        <p v-if="error" role="status" class="text-xs">{{ error }}
            <UButton v-if="allowed" size="xs" variant="ghost" @click="subscription?.retry()">Retry</UButton>
        </p>
    </div>
</template>
