<script setup lang="ts">
/**
 * What a linked device shows above the message box: the computer can't be reached, a message is
 * waiting for it, or something only the computer can put right. One sentence and one button.
 */
import { computed, ref } from 'vue';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import LinkedNotice from './LinkedNotice.vue';

const props = defineProps<{ controller: ReturnType<typeof useAgentComposer> }>();
const device = useLinkedDevice()!;
const { session, banner, thread, binding } = props.controller;

const held = computed(() => session.state.held?.threadId === thread.value?.id ? session.state.held : null);
const heldError = computed(() => session.state.heldError?.threadId === thread.value?.id ? session.state.heldError : null);
const waiting = computed(() => {
    if (!held.value) return '';
    if (held.value.sending) return 'Sending your waiting message…';
    if (device.problem) return `${device.problem} Your message sends when it’s back. Keep this tab open.`;
    if (device.locked) return 'Unlock to send your waiting message.';
    return 'Your message sends as soon as the agent is ready. Keep this tab open.';
});

/** The agent's own trouble. Putting it right happens on the computer. */
const agentTrouble = computed(() => {
    const name = binding.value?.displayName;
    const there = `on ${device.hostName}`;
    switch (banner.value?.kind) {
        case 'offline': return `${name} is offline. Check it ${there}.`;
        case 'paused': return banner.value.hostPaused
            ? `OR3 is paused ${there}. Resume it there.` : `${name} is paused. Resume it ${there}.`;
        case 'sign_in': return `${name} needs you to sign in again. Do this ${there}.`;
        default: return '';
    }
});

const trying = ref(false);
async function tryAgain() {
    trying.value = true;
    await session.connect();
    trying.value = false;
}
</script>

<template>
    <LinkedNotice v-if="held" :text="waiting" :action="held.sending ? undefined : 'Cancel'" data-held
        @act="session.cancelHeld()" />
    <LinkedNotice v-else-if="device.problem" tone="warning" :text="device.problem" data-problem
        :action="controller.hasDraft.value && !session.state.held ? 'Send when it’s back' : 'Try again'"
        :busy="trying" @act="controller.hasDraft.value && !session.state.held ? controller.sendWhenBack() : tryAgain()" />
    <LinkedNotice v-else-if="agentTrouble" :text="agentTrouble" />
    <LinkedNotice v-if="heldError && !held" tone="warning" :text="heldError.message" action="OK" data-held-error
        @act="session.state.heldError = null" />
</template>
