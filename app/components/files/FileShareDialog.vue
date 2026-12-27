<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import AppModal from '~/components/ui/AppModal.vue';
import { maxSharedFileBytes } from '~~/shared/files/share';

const props = defineProps<{ name: string; hash: string; workspace: string; owner: string; device: boolean }>();
const emit = defineEmits<{ close: []; device: [] }>();
type Link = { id: string; expires: number; token?: string };
const link = ref<Link | null>(null);
const url = ref('');
const copied = ref(false);
const loopback = import.meta.client && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const pending = ref('');
const error = ref('');
const controller = new AbortController();
let expiry: ReturnType<typeof setTimeout> | undefined;

function clearLink() {
    clearTimeout(expiry);
    link.value = null;
    url.value = '';
    copied.value = false;
}
async function update(action: 'status' | 'create' | 'revoke') {
    if (pending.value) return;
    pending.value = action;
    error.value = '';
    try {
        const result = await $fetch<{ link: Link | null }>('/api/storage/share', {
            method: 'POST', retry: 0, signal: controller.signal,
            headers: { 'x-or3-cloud-intent': 'mutation', 'x-or3-account-id': props.owner },
            body: { action, hash: props.hash, workspace: props.workspace, id: link.value?.id },
        });
        if (controller.signal.aborted) return;
        clearLink();
        link.value = result.link;
        if (result.link) {
            if (result.link.token) url.value = location.origin + '/api/shared-file#' + result.link.token;
            expiry = setTimeout(clearLink, Math.max(0, result.link.expires - Date.now()));
        }
    } catch (cause) {
        const status = (cause as { statusCode?: number }).statusCode;
        error.value = status === 413 ? 'Share files up to ' + Math.floor(maxSharedFileBytes / 1048576) + ' MB.'
            : status === 409 ? 'Check for an existing link or revoke an older one.'
            : status === 404 ? 'Wait for this file to finish syncing and try again.'
            : 'Couldn’t update sharing. Check your connection and try again.';
    } finally { pending.value = ''; }
}

async function copy() {
    try {
        await navigator.clipboard.writeText(url.value);
        copied.value = true;
        error.value = '';
    } catch { error.value = 'Select and copy the link above.'; }
}
onMounted(() => update('status'));
onBeforeUnmount(() => { controller.abort(); clearLink(); });
</script>

<template>
    <AppModal :open="true" title="Share file" @update:open="!$event && emit('close')">
        <p class="font-medium wrap-anywhere">{{ name }}</p>
        <p class="mt-2 text-sm text-muted" role="status">
            <template v-if="pending === 'status'">Checking link…</template>
            <template v-else-if="link">
                One download · Expires {{ new Date(link.expires).toLocaleString() }}
                <span v-if="!url" class="block">Revoke the existing link to create another.</span>
            </template>
            <template v-else>Anyone with the link can download a copy once within 24 hours.</template>
        </p>
        <input v-if="url" aria-label="Download link" class="mt-3 w-full rounded-lg border border-default p-2 text-sm"
            readonly :value="url" @focus="($event.target as HTMLInputElement).select()" />
        <p v-if="loopback && url" class="mt-2 text-sm text-muted">This address only works on this device.</p>
        <p v-if="error" role="alert" class="mt-2 text-sm text-error">{{ error }}</p>
        <template #footer>
            <UButton v-if="device" color="neutral" variant="ghost" label="Share via device" :disabled="!!pending" @click="emit('device')" />
            <UButton v-if="link" color="error" variant="soft" label="Revoke link" :loading="pending === 'revoke'" @click="update('revoke')" />
            <UButton v-if="url" :label="copied ? 'Copied' : 'Copy link'" :disabled="!!pending" @click="copy" />
            <UButton v-else-if="!link && error" label="Check link" :loading="!!pending" @click="update('status')" />
            <UButton v-else-if="!link" label="Create link" :disabled="!!pending" :loading="pending === 'create'" @click="update('create')" />
        </template>
    </AppModal>
</template>
