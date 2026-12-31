<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { isValidOpenRouterKeyFormat, persistUserApiKey } from '~/core/auth/useUserApiKey';

const visible = ref(false);
const key = ref('');
const busy = ref(false);
const problem = ref('');
const open = () => { visible.value = true; };
onMounted(() => window.addEventListener('or3:remote-add-key', open));
onUnmounted(() => window.removeEventListener('or3:remote-add-key', open));
async function save() {
    if (!isValidOpenRouterKeyFormat(key.value)) {
        problem.value = 'Enter your OpenRouter key starting with sk-or-.';
        return;
    }
    busy.value = true;
    try {
        await persistUserApiKey(key.value);
        visible.value = false;
    } catch { problem.value = 'Couldn’t save this key. Check your connection and try again.'; }
    finally { busy.value = false; }
}
</script>

<template>
    <UModal v-model:open="visible" title="Connect OpenRouter" @after:leave="key = ''; problem = ''">
        <template #body>
            <form class="grid gap-4" @submit.prevent="save">
                <p class="text-sm">Your key is saved on the Mac hosting this workspace. Only continue if you trust the host.</p>
                <UFormField label="OpenRouter API key" :error="problem || undefined">
                    <UInput v-model="key" class="w-full" type="password" autocomplete="off" placeholder="sk-or-…" required />
                </UFormField>
                <a class="text-sm underline" href="https://openrouter.ai/keys" target="_blank" rel="noopener noreferrer">Get a key from OpenRouter</a>
                <UButton type="submit" block :loading="busy" :disabled="!key.trim()">Save key</UButton>
            </form>
        </template>
    </UModal>
</template>
