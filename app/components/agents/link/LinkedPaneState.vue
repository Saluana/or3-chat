<script setup lang="ts">
/** What an agent chat shows on a linked device when there is nothing of it on the screen. */
import { computed, ref } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import LinkedNotice from './LinkedNotice.vue';
import LinkedUnlock from './LinkedUnlock.vue';

const device = useLinkedDevice()!;
const session = useAgentSession();
const message = computed(() => device.removed ? 'This device was removed. Link it again from Agents in the sidebar.'
    : device.saved === null ? 'To read this chat, link your device from Agents in the sidebar.'
    : session.state.status === 'connecting' ? 'Loading conversation…'
    : session.state.status === 'ready' ? 'This chat isn’t shared with this device.'
    : 'Open Agents in the sidebar to reconnect.');
const trying = ref(false);
async function tryAgain() {
    trying.value = true;
    await session.connect();
    trying.value = false;
}
</script>

<template>
    <div class="m-auto flex w-full max-w-sm flex-col items-center gap-3 px-4 text-center text-sm">
        <LinkedUnlock v-if="session.state.readingLocked" title="Unlock to read and send" />
        <LinkedNotice v-else-if="device.problem" tone="warning" :text="device.problem" action="Try again"
            :busy="trying" @act="tryAgain" />
        <p v-else role="status">{{ message }}</p>
    </div>
</template>
