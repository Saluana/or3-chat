<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { UAlert, UButton, UFormField, USelect } from '#components';
import { $fetch } from 'ofetch';
import type { FreeConnectorPolicy } from '../types';

type Choice = 'default' | 'enabled' | 'disabled';
const options: { label: string; value: Choice }[] = [
    { label: 'Use deployment default', value: 'default' },
    { label: 'Allow for Free Local', value: 'enabled' },
    { label: 'Require Cloud access', value: 'disabled' },
];
const endpoint = '/api/admin/hosted-billing/free-connectors';
const policy = ref<FreeConnectorPolicy>();
const choice = ref<Choice>('default');
const busy = ref(false);
const error = ref('');
const saved = ref(false);

async function load(update = false) {
    busy.value = true;
    error.value = '';
    saved.value = false;
    try {
        policy.value = await $fetch<FreeConnectorPolicy>(endpoint, update
            ? { method: 'POST', headers: { 'x-or3-admin-intent': 'admin' }, body: {
                previousOverride: policy.value?.override ?? null,
                override: choice.value === 'default' ? null : choice.value === 'enabled',
            }, retry: 0 }
            : { retry: 0 });
        choice.value = policy.value.override === null ? 'default' : policy.value.override ? 'enabled' : 'disabled';
        saved.value = update;
    } catch (cause) {
        error.value = (cause as { statusCode?: number })?.statusCode === 409
            ? 'Another administrator changed this policy. Reload before saving.'
            : update ? 'Could not save the Connectors policy.' : 'Could not load the Connectors policy.';
    }
    finally { busy.value = false; }
}

onMounted(() => load());
</script>

<template>
    <form class="max-w-xl space-y-3" @submit.prevent="load(true)">
        <h2 class="text-lg font-semibold">Connectors on Free Local</h2>
        <p class="text-sm text-muted">Allow signed-in Free Local users to use read-only MCP actions from their browser. Cloud OAuth, sync, file storage, and background jobs stay off.</p>
        <UAlert v-if="error" color="error" :title="error" />
        <template v-if="policy">
            <UFormField label="Free Local Connectors">
                <USelect v-model="choice" :items="options" :disabled="busy" />
            </UFormField>
            <p class="text-sm text-muted">Currently {{ policy.enabled ? 'allowed' : 'Cloud access required' }}. Deployment default: {{ policy.deploymentDefault ? 'allowed' : 'Cloud access required' }}.</p>
            <UButton type="submit" :loading="busy">Save Connectors policy</UButton>
            <UButton type="button" variant="ghost" :disabled="busy" @click="load()">Reload policy</UButton>
            <p v-if="saved" role="status" class="text-sm">Connectors policy saved.</p>
        </template>
        <UButton v-else-if="error" type="button" :loading="busy" @click="load()">Retry</UButton>
        <p v-else-if="busy" role="status" class="text-sm">Loading Connectors policy…</p>
    </form>
</template>
