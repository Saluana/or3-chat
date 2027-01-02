<template>
    <section class="space-y-3 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)] p-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <h2 class="font-semibold">Remote access</h2>
            <UFormField label="Trusted plugins" orientation="horizontal">
                <USelect v-model="mode" :items="choices" :disabled="saving" class="min-w-44" />
            </UFormField>
        </div>
        <p class="text-sm text-[var(--md-on-surface-variant)]">
            Trusted plugins run inside the workspace and can read chats and act as the signed-in user. Isolated plugins keep their existing permissions.
        </p>
        <fieldset v-if="mode === 'selected'" :disabled="saving" class="space-y-2">
            <legend class="mb-2 text-sm font-medium">Allow these accounts in addition to the Mac owner</legend>
            <UCheckbox v-for="user in initial.users" :key="user.id" :label="user.email"
                :model-value="selected.includes(user.id)" @update:model-value="toggle(user.id, $event === true)" />
            <p v-if="!initial.users.length" class="text-sm">No other accounts on this Mac yet.</p>
        </fieldset>
        <div class="flex flex-wrap items-center gap-3">
            <UButton v-if="dirty || saving" :loading="saving" @click="save">Save changes</UButton>
            <span role="status" class="text-sm" :class="failed ? 'text-[var(--md-error)]' : 'text-[var(--md-on-surface-variant)]'">
                {{ message }}
            </span>
        </div>
    </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import type { RemotePluginSettings } from '~~/shared/remote-access/trusted-plugins';

const props = defineProps<{ initial: RemotePluginSettings }>();
const emit = defineEmits<{ saved: [settings: RemotePluginSettings] }>();
const choices = [
    { label: 'Disabled', value: 'disabled' },
    { label: 'Owner only', value: 'owner' },
    { label: 'Selected users', value: 'selected' },
    { label: 'Everyone', value: 'everyone' },
];
const mode = ref(props.initial.mode);
const selected = ref(props.initial.selected);
const saving = ref(false);
const failed = ref(false);
const message = ref('');
const dirty = computed(() => mode.value !== props.initial.mode ||
    (mode.value === 'selected' && (selected.value.length !== props.initial.selected.length ||
        selected.value.some(id => !props.initial.selected.includes(id)))));
watch([mode, selected], () => { message.value = ''; }, { flush: 'sync' });

function toggle(id: string, enabled: boolean) {
    selected.value = enabled ? [...selected.value, id] : selected.value.filter(item => item !== id);
}

async function save() {
    if (!dirty.value || saving.value) return;
    saving.value = true;
    message.value = '';
    try {
        const settings = await $fetch<RemotePluginSettings, '/api/admin/plugins/remote-access'>('/api/admin/plugins/remote-access', {
            method: 'POST', headers: ADMIN_HEADERS,
            body: { mode: mode.value, selected: selected.value.filter(id => props.initial.users.some(user => user.id === id)) },
        });
        selected.value = settings.selected;
        emit('saved', settings);
        failed.value = false;
        message.value = 'Saved. Reload open workspaces to apply changes.';
    } catch (error) {
        failed.value = true;
        message.value = (error as { data?: { statusMessage?: string } })?.data?.statusMessage || 'Could not save. Refresh and try again.';
    } finally {
        saving.value = false;
    }
}
</script>
