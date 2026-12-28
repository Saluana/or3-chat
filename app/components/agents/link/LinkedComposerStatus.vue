<script setup lang="ts">
/**
 * What a linked device shows above the message box: the computer can't be reached, a message is
 * waiting for it, or something only the computer can put right. One sentence and one button.
 */
import { computed } from 'vue';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useLinkedPrompt } from './useLinkedPrompt';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { agentName } from '~~/shared/agents/names';
import LinkedNotice from './LinkedNotice.vue';

const props = defineProps<{ controller: ReturnType<typeof useAgentComposer> }>();
const device = useLinkedDevice()!;
const { session, banner, thread, binding } = props.controller;

const held = computed(() => session.state.held?.threadId === thread.value?.id ? session.state.held : null);
const heldError = computed(() => session.state.heldError?.threadId === thread.value?.id ? session.state.heldError : null);
function actOnHeld() {
    if (device.mustReload && !held.value?.error) void device.tryAgain();
    else void session.cancelHeld();
}
const waiting = computed(() => {
    if (!held.value) return '';
    if (held.value.sending) return 'Sending…';
    if (held.value.error) return held.value.error;
    if (held.value.saving) return 'Saving on this device…';
    if (device.mustReload) return 'Queued. Reload to reconnect.';
    if (!held.value.saved) return 'Queued. Keep this tab open.';
    if (device.locked) return 'Queued until you unlock.';
    if (!device.problem && agentTrouble.value) return 'Queued. ' + agentTrouble.value;
    return 'Queued on this device.';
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

/** Only queue when explicitly requested. */
const { openAgentThread } = useAgentNavigation();
const eligible = computed(() => props.controller.hasDraft.value && !device.mustReload && !device.locked
    && !props.controller.readingFiles.value && !props.controller.unsupported.value && !session.state.readingLocked);
const mayWait = computed(() => eligible.value && !session.state.held);
const occupied = computed(() => eligible.value && !held.value && session.state.held?.threadId);
const mayOpen = computed(() => occupied.value && session.state.threads.some(t => t.id === occupied.value));
function viewWaiting() {
    if (mayOpen.value && occupied.value) void openAgentThread(occupied.value);
}
useLinkedPrompt(() => !!device.problem && !held.value);
</script>

<template>
    <LinkedNotice v-if="held" :preview="device.locked ? undefined : session.heldPreview(held.threadId)" :text="waiting"
        :action="held.sending || held.saving ? undefined : device.mustReload && !held.error ? 'Reload' : 'Cancel'" data-held
        @act="actOnHeld" />
    <LinkedNotice v-else-if="device.problem && occupied" text="Another chat has a message waiting. Only one can wait offline."
        :action="mayOpen ? 'View message' : undefined" @act="viewWaiting" />
    <LinkedNotice v-else-if="device.problem" :text="device.problem" data-problem
        :action="mayWait ? 'Send when it’s back' : device.retryLabel"
        :busy="device.trying" @act="mayWait ? controller.sendWhenBack() : device.tryAgain()" />
    <LinkedNotice v-else-if="agentTrouble" :text="agentTrouble" />
    <LinkedNotice v-if="heldError && !held" :text="heldError.message" action="OK" data-held-error
        @act="session.state.heldError = null" />
</template>
