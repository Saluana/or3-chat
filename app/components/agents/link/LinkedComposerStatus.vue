<script setup lang="ts">
/**
 * What a linked device shows above the message box: the computer can't be reached, a message is
 * waiting for it, or something only the computer can put right. One sentence and one button.
 */
import { computed } from 'vue';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';
import { useLinkedPrompt } from './useLinkedPrompt';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { agentName } from '~~/shared/agents/names';
import LinkedNotice from './LinkedNotice.vue';

const props = defineProps<{ controller: ReturnType<typeof useAgentComposer> }>();
const device = useLinkedDevice()!;
const { session, banner, thread, binding } = props.controller;

const held = computed(() => session.state.held?.threadId === thread.value?.id ? session.state.held : null);
const heldError = computed(() => session.state.heldError?.threadId === thread.value?.id ? session.state.heldError : null);
const waiting = computed(() => {
    if (!held.value) return '';
    if (held.value.sending) return 'Sending…';
    if (device.locked) return 'Queued until you unlock.';
    return 'Queued. Keep this tab open.';
});

/** The agent's own trouble. Putting it right happens on the computer. */
const agentTrouble = computed(() => {
    const name = binding.value && agentName(binding.value);
    const there = `on ${device.hostName}`;
    switch (banner.value?.kind) {
        case 'offline': return `${name} is offline. Check it ${there}.`;
        case 'paused': return banner.value.hostPaused
            ? `Resume OR3 ${there}.` : `Resume ${name} ${there}.`;
        case 'sign_in': return `Sign in to ${name} again ${there}.`;
        default: return '';
    }
});

/** A message can wait for the computer, but not through a reload. */
const mayWait = computed(() => props.controller.hasDraft.value && !session.state.held && !device.mustReload);
useLinkedPrompt(() => !!device.problem && !held.value);
</script>

<template>
    <LinkedNotice v-if="held" :preview="session.heldPreview(held.threadId)" :text="waiting" :action="held.sending ? undefined : 'Cancel'" data-held
        @act="session.cancelHeld()" />
    <LinkedNotice v-else-if="device.problem" :text="device.problem" data-problem
        :action="mayWait ? 'Send when it’s back' : device.retryLabel"
        :busy="device.trying || (mayWait && controller.readingFiles.value)" @act="mayWait ? controller.sendWhenBack() : device.tryAgain()" />
    <LinkedNotice v-else-if="agentTrouble" :text="agentTrouble" />
    <LinkedNotice v-if="heldError && !held" :text="heldError.message" action="OK" data-held-error
        @act="session.state.heldError = null" />
</template>
