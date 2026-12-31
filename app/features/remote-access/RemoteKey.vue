<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch } from 'vue';
import { useRemoteKeyDialog } from '~/utils/remote-access';
import { isValidOpenRouterKeyFormat, persistUserApiKey } from '~/core/auth/useUserApiKey';

const visible = useRemoteKeyDialog();
const key = ref('');
const busy = ref(false);
const problem = ref('');
// A pending save belongs to one edit in one opening of the dialog.
let revision = 0;
watch(key, () => {
    ++revision;
    problem.value = '';
}, { flush: 'sync' });
watch(visible, shown => {
    if (!shown) key.value = problem.value = '';
}, { flush: 'sync' });
const open = () => { visible.value = true; };
onMounted(() => window.addEventListener('or3:remote-add-key', open));
onUnmounted(() => {
    visible.value = false;
    window.removeEventListener('or3:remote-add-key', open);
});
async function save() {
    if (busy.value) return;
    if (!isValidOpenRouterKeyFormat(key.value)) {
        problem.value = 'Enter your OpenRouter key starting with sk-or-.';
        return;
    }
    const mine = revision;
    busy.value = true;
    problem.value = '';
    try {
        await persistUserApiKey(key.value);
        if (mine === revision) visible.value = false;
    } catch {
        if (mine === revision) problem.value = 'Couldn’t save this key. Check your connection and try again.';
    } finally { busy.value = false; }
}
</script>

<template>
    <UModal v-model:open="visible" title="Connect OpenRouter">
        <template #body>
            <form class="grid gap-4" @submit.prevent="save">
                <p class="text-sm">Your key is saved on the Mac hosting this workspace. Only continue if you trust the host.</p>
                <UFormField label="OpenRouter API key" :error="problem || undefined">
                    <UInput v-model="key" class="w-full" type="password" autocomplete="off" placeholder="sk-or-…" required />
                </UFormField>
                <a class="text-sm underline" href="https://openrouter.ai/keys" target="_blank" rel="noopener noreferrer">Get a key from OpenRouter</a>
                <UButton type="submit" block :loading="busy" :disabled="busy || !key.trim()">Save key</UButton>
            </form>
        </template>
    </UModal>
</template>
