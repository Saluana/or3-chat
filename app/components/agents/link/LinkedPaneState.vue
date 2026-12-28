<script setup lang="ts">
/** What an agent chat shows on a linked device when there is nothing of it on the screen. */
import { computed } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useLinkedPrompt } from './useLinkedPrompt';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import LinkedNotice from './LinkedNotice.vue';
import LinkedUnlock from './LinkedUnlock.vue';

const device = useLinkedDevice()!;
const session = useAgentSession();
const message = computed(() => device.removed ? 'This device was removed. Open Agents to link it again.'
    : device.saved === null ? 'Open Agents to link your device.'
    : session.state.status === 'connecting' ? 'Loading conversation…'
    : session.state.status === 'ready' ? 'This chat isn’t shared with this device.'
    : 'Open Agents in the sidebar to reconnect.');
useLinkedPrompt(() => !!device.problem || session.state.readingLocked);
</script>

<template>
    <div class="m-auto flex w-full max-w-sm flex-col items-center gap-3 px-4 text-center text-sm">
        <LinkedNotice v-if="device.problem" :text="device.problem" :action="device.retryLabel"
            :busy="device.trying" @act="device.tryAgain()" />
        <LinkedUnlock v-else-if="session.state.readingLocked" title="Unlock to read and send" />
        <p v-else role="status">{{ message }}</p>
    </div>
</template>
