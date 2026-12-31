<script setup lang="ts">
import { onMounted, ref } from 'vue';
import PlainCard from '~/components/desktop/PlainCard.vue';
import { directory } from '~/features/remote-access/directory';

definePageMeta({ layout: false, lockPageProtected: true, lockPageSignInRequired: true });
const icon = useIcon('glyph.laptop');
const busy = ref(false);
const problem = ref(false);
const binding = ref<{ origin: string | null; revision: number | null }>();
async function update(revoke = false) {
    if (busy.value) return;
    busy.value = true;
    problem.value = false;
    try {
        if (revoke && binding.value?.origin) await directory('revoke', { origin: binding.value.origin, revision: binding.value.revision });
        binding.value = await directory('binding');
    } catch { problem.value = true; }
    finally { busy.value = false; }
}
onMounted(() => void update());
</script>

<template>
    <PlainCard :icon="icon" :busy="busy">
        <h1 class="text-lg font-semibold">Remote access</h1>
        <template v-if="problem">
            <p role="alert">Couldn’t confirm access. Check the connection and try again.</p>
            <UButton color="neutral" variant="outline" @click="update()">Try again</UButton>
        </template>
        <template v-else-if="binding?.origin">
            <p class="break-all">{{ binding.origin }}</p>
            <p class="text-sm">Disconnecting stops remote access within five minutes. Your files stay on the Mac.</p>
            <UButton color="error" variant="soft" :disabled="busy" @click="update(true)">Disconnect Mac</UButton>
        </template>
        <p v-else-if="binding" role="status">No Mac is connected.</p>
        <UButton color="neutral" variant="ghost" to="/">Back to OR3</UButton>
    </PlainCard>
</template>
