<script setup lang="ts">
import { ref } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { remoteRequest } from '~/utils/remote-access';

const { data } = useSessionContext();
const avatar = useIcon('sidebar.user');
const busy = ref(false);
async function logout() {
    if (busy.value) return;
    busy.value = true;
    try { await remoteRequest('session.end', {}, AbortSignal.timeout(5_000)); }
    catch { window.dispatchEvent(new Event('or3:remote-session-ended')); }
}
</script>

<template>
    <UPopover :content="{ side: 'right', align: 'end', sideOffset: 8 }">
        <UButton color="neutral" variant="ghost" :icon="avatar" aria-label="Account" />
        <template #content>
            <div class="grid max-w-xs gap-2 p-3!">
                <p class="text-sm break-all">{{ data?.session?.user?.email || 'Remote workspace' }}</p>
                <UButton block color="neutral" variant="outline" :loading="busy" @click="logout">Sign out</UButton>
            </div>
        </template>
    </UPopover>
</template>
