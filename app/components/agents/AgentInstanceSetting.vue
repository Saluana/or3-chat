<script setup lang="ts">
/** The instance switch, for the admin Features page. Off by default. */
import { onMounted, ref, useId, watch } from 'vue';

const emit = defineEmits<{ change: [enabled: boolean] }>();
const enabled = ref(false);
const busy = ref(true);
const loaded = ref(false);
const forbidden = ref(false);
const saved = ref(false);
watch(enabled, on => emit('change', on));
const error = ref('');
const ids = useId();

const refused = (failure: unknown) => {
    const status = (failure as { statusCode?: number } | null)?.statusCode;
    return status === 401 || status === 403;
};

async function load() {
    busy.value = true;
    error.value = '';
    try {
        enabled.value = (await $fetch<{ experimentalAgentsEnabled: boolean }>('/api/admin/agents-policy')).experimentalAgentsEnabled;
        loaded.value = true;
    } catch (failure) {
        if (refused(failure)) forbidden.value = true;
        else error.value = 'Couldn’t load the Agents setting.';
    } finally {
        busy.value = false;
    }
}
onMounted(load);

async function save(next: boolean) {
    busy.value = true;
    error.value = '';
    saved.value = false;
    try {
        const result = await $fetch<{ experimentalAgentsEnabled: boolean }>('/api/admin/agents-policy', {
            method: 'POST',
            headers: { 'x-or3-admin-intent': 'admin' },
            body: { experimentalAgentsEnabled: next },
        });
        enabled.value = result.experimentalAgentsEnabled;
        saved.value = true;
    } catch (failure) {
        error.value = refused(failure)
            ? 'Only a super admin can change this. Nothing changed.'
            : 'Couldn’t save the Agents setting. Nothing changed.';
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <div class="flex flex-col gap-3 rounded-[var(--md-border-radius,0.75rem)] border-[length:var(--md-border-width)] border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6"
        data-agent-instance-setting>
        <div class="min-w-0 flex-1">
            <p :id="`${ids}-label`" class="text-sm font-medium">Agents (Experimental)</p>
            <p :id="`${ids}-help`" class="mt-1 text-sm leading-relaxed opacity-70">
                Lets people here opt in to chatting with agents running on their own computers. Turning this off
                <strong>hides Agents for everyone on this OR3</strong>. It doesn’t stop a connector already running on
                someone’s computer, and this server never sees agent chats.
            </p>
            <p v-if="forbidden" role="status" class="mt-1 text-sm opacity-70">Only a super admin can see or change this.</p>
            <p v-if="saved" role="status" class="mt-1 text-sm">
                Saved. Agents are {{ enabled ? 'available to people who opt in' : 'hidden for everyone on this OR3' }}.
            </p>
            <p v-if="error" role="alert" class="mt-1 text-sm text-(--md-error)">{{ error }}</p>
        </div>
        <UButton v-if="error && !loaded" color="neutral" variant="soft" :disabled="busy" @click="load">Try again</UButton>
        <USwitch v-else-if="!forbidden" :aria-labelledby="`${ids}-label`" :aria-describedby="`${ids}-help`"
            :model-value="enabled" :disabled="busy || !loaded" @update:model-value="save($event)" />
    </div>
</template>
