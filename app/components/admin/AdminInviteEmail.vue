<template>
    <section :aria-busy="busy" ref="card" class="space-y-3 rounded-xl border border-default p-4" aria-labelledby="invite-email-heading">
        <div class="flex flex-wrap items-center gap-2">
            <h2 ref="heading" tabindex="-1" id="invite-email-heading" class="font-semibold">Invite email</h2>
            <UBadge v-if="state?.storageConfigured" :color="state.enabled && !state.blocked ? 'success' : 'neutral'">
                {{ badge }}
            </UBadge>
        </div>
        <p class="text-sm text-muted">Cloudflare will receive the recipient’s address and private invitation link for every workspace and admin signup on this site.</p>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <div v-if="!state && busy" aria-hidden="true" class="h-9" />
        <UButton v-else-if="!state" :loading="busy" variant="outline" @click="refresh">Retry</UButton>
        <p v-else-if="!state.storageConfigured" class="text-sm text-muted">Configure the OR3 secrets service and namespace to use invite email.</p>
        <template v-else>
            <p v-if="state.blocked" class="text-sm" role="status">{{ state.blocked }}</p>
            <p v-if="state.version" class="text-sm break-all">Cloudflare Invites {{ state.version }} · {{ state.appearance }} · {{ state.digest }}</p>
            <UButton v-if="state.corrupt" color="error" :disabled="busy" @click="uninstall">Uninstall</UButton>
            <label v-else class="block text-sm">Choose the admin ZIP (up to 8 KiB)
                <input class="block w-full mt-1" type="file" accept=".zip" :disabled="busy" @change="upload">
            </label>
            <template v-if="state.version">
                <form class="grid gap-3 sm:grid-cols-2" @submit.prevent="save">
                    <UFormField label="Cloudflare account ID">
                        <UInput v-model="account" class="w-full" required pattern="[0-9a-fA-F]{32}" />
                    </UFormField>
                    <UFormField label="Sender address">
                        <UInput v-model="from" class="w-full" type="email" required />
                    </UFormField>
                    <UFormField label="App name">
                        <UInput v-model="name" class="w-full" required maxlength="80" />
                    </UFormField>
                    <UFormField label="Email Sending Write token">
                        <UInput v-model="token" class="w-full" type="password" :readonly="busy" autocomplete="new-password"
                            :required="!state.configured || state.accountId !== account"
                            :placeholder="state.configured ? 'Leave blank to keep existing token' : 'Scoped API token'" />
                    </UFormField>
                    <p class="sm:col-span-2 text-sm text-muted">Use a verified sending domain. After saving changes or replacing the package, review and enable delivery again.</p>
                    <UButton type="submit" class="justify-self-start" :disabled="busy">Save sender</UButton>
                </form>
                <div class="flex flex-wrap gap-2">
                    <UButton v-if="state.enabled" :disabled="busy" @click="submit('disable')">Disable email</UButton>
                    <UButton v-else :disabled="busy || !state.configured || !!state.blocked || dirty" @click="enable">Enable email</UButton>
                    <UButton color="error" variant="outline" :disabled="busy" @click="uninstall">Uninstall</UButton>
                </div>
            </template>
        </template>
        <p role="status" class="text-sm">{{ notice }}</p>
    </section>
</template>

<script setup lang="ts">
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';

const url = '/api/admin/plugins/invite-email';
const read = () => $fetch(url, { headers: ADMIN_HEADERS, retry: 0 });
const state = ref<Awaited<ReturnType<typeof read>>>();
const card = ref<HTMLElement>();
const heading = ref<HTMLElement>();
const badge = computed(() => {
    const value = state.value;
    if (value?.corrupt) return 'Invalid';
    if (!value?.version) return 'Not installed';
    if (!value.enabled) return 'Disabled';
    return value.blocked ? 'Enabled (blocked)' : 'Enabled';
});
const busy = ref(true);
const error = ref('');
const notice = ref('');
const account = ref('');
const from = ref('');
const name = ref('');
const token = ref('');
const dirty = computed(() => !!token.value || account.value !== state.value?.accountId ||
    from.value !== state.value?.from || name.value !== state.value?.appName);

async function reload(keepDraft = false) {
    const value = await read();
    state.value = value;
    if (keepDraft && value.version) return;
    token.value = '';
    account.value = value.accountId ?? '';
    from.value = value.from ?? '';
    name.value = value.appName ?? 'OR3 Chat';
}
async function refresh() {
    busy.value = true;
    error.value = '';
    try { await reload(); }
    catch { error.value = 'Invite email unavailable. Check the OR3 secrets service.'; }
    finally { busy.value = false; }
}
onMounted(refresh);

async function submit(action: string, fields = {}) {
    if (busy.value || !state.value) return;
    busy.value = true;
    const focused = document.activeElement;
    const restore = focused instanceof HTMLElement && card.value?.contains(focused) ? focused : null;
    error.value = notice.value = '';
    try {
        await $fetch<{ revision: number }, typeof url>(url, { method: 'POST', headers: ADMIN_HEADERS, retry: 0,
            body: { action, expectedRevision: state.value.revision, ...fields } });
        token.value = '';
        await reload();
        notice.value = action === 'uninstall' ? 'Uninstalled. Revoke the dedicated Cloudflare token.' : 'Invite email settings updated.';
    } catch (cause) {
        const failure = cause as { statusCode?: number; data?: { statusMessage?: string } };
        const status = failure.statusCode;
        if (status === 409 || status === 422) {
            try { await reload(action === 'configure'); }
            catch { error.value = 'Unable to refresh settings. Check the secrets service.'; return; }
        }
        switch (status) {
            case 400: error.value = 'Check the admin ZIP or sender fields.'; break;
            case 409: error.value = 'Settings changed. Review the current version before trying again.'; break;
            case 413: error.value = 'The upload is too large. Choose an admin ZIP up to 8 KiB.'; break;
            case 422: error.value = state.value?.blocked || failure.data?.statusMessage || 'Check sender setup before enabling email.'; break;
            case 429: error.value = 'Too many requests. Wait a moment and try again.'; break;
            case 503: error.value = 'Invite email storage is unavailable. Check the secrets service and try again.'; break;
            default: error.value = 'Could not confirm the change. Refresh to check its status.';
        }
    } finally {
        busy.value = false;
        await nextTick();
        // Disabling a native button can blur it. Leave focus alone if the user moved on.
        if (restore && document.activeElement === document.body) {
            if (restore.isConnected && !restore.matches(':disabled')) restore.focus();
            else heading.value?.focus();
        }
    }
}
async function upload(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 8192) { error.value = 'Select the smaller admin ZIP.'; return; }
    if (state.value?.version && !window.confirm('Replace the current package? A different package disables sending until you enable it again.')) return;
    await submit('install', { zipBase64: btoa(String.fromCharCode(...new Uint8Array(await file.arrayBuffer()))) });
}
function save() {
    void submit('configure', { accountId: account.value, from: from.value, appName: name.value, token: token.value || undefined });
}
function enable() {
    if (window.confirm('Allow Cloudflare to process recipient addresses and private links for all site invitations?')) void submit('enable');
}
function uninstall() {
    if (window.confirm('Remove this package and its stored Cloudflare credentials?')) void submit('uninstall');
}
</script>
