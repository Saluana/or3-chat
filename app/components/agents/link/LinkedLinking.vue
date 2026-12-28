<script setup lang="ts">
/** Linking this device: ready, the same code on both screens, and how it ended. */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { linkErrorText } from '../../../../packages/agent-link/src/contract';
import { refocus } from './refocus';

const device = useLinkedDevice()!;
/** Often enough to feel immediate. The server allows 60 looks a minute for one person, across their open pages. */
let timer: ReturnType<typeof setInterval> | undefined;
const look = () => {
    if (!document.hidden && (device.linking.step === 'ready' || device.linking.step === 'failed')) void device.lookForOffer();
};
const root = ref<HTMLElement>();
// Link becomes Cancel under the finger, and the other way round.
watch(() => device.linking.step, () => void refocus(root.value, 'button'));
onMounted(() => {
    // Inside the Mac app, looking around links nothing. Permission is asked when a chat is opened.
    if (device.showAgents) return;
    look();
    timer = setInterval(look, 2500);
    document.addEventListener('visibilitychange', look);
});
onBeforeUnmount(() => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', look);
});
</script>

<template>
    <!-- Inside the Mac app there is no other device and no code. macOS asks. -->
    <section v-if="device.showAgents" ref="root" class="linked-linking" :data-step="device.linking.step">
        <h3 class="linked-linking__title">Agents on this Mac</h3>
        <p v-if="device.linking.step !== 'ready'" role="status" class="linked-linking__text">
            {{ device.linking.step === 'failed' ? device.linking.message : 'Confirm in the OR3 dialog.' }}
        </p>
        <UButton v-if="device.linking.step === 'code' || device.linking.step === 'connecting'" variant="ghost"
            color="neutral" class="linked-linking__button" @click="device.cancelLinking()">Cancel</UButton>
        <UButton v-else class="linked-linking__button" data-choose-agents @click="device.showAgents()">Choose agents</UButton>
    </section>
    <section v-else ref="root" class="linked-linking" :data-step="device.linking.step">
        <h3 v-if="!device.offer || device.linking.step !== 'ready'" class="linked-linking__title">Link your device</h3>
        <div role="status" aria-live="polite" class="linked-linking__body">
            <template v-if="device.linking.step === 'code'">
                <p class="linked-linking__code" aria-hidden="true">{{ device.linking.code }}</p>
                <!-- One digit at a time, to compare by ear. -->
                <p class="sr-only">Matching code {{ device.linking.code.replace(/\D/g, '').split('').join(' ') }}</p>
                <p class="linked-linking__text">Check your computer shows the same code, then choose Allow there.</p>
            </template>
            <p v-else-if="device.linking.step === 'connecting'" class="linked-linking__text">Connecting to your computer…</p>
            <p v-else-if="device.offerStatus === 'unavailable' && !device.offer" class="linked-linking__text">Couldn’t check for your computer. Trying again…</p>
            <template v-else-if="device.linking.step === 'failed' && !device.offer">
                <p class="linked-linking__text">{{ device.linking.message }}</p>
                <p v-if="device.linking.reason === 'link_refused'" class="linked-linking__hint">
                    To try again, choose <strong>OR3 → Link your device</strong> in your Mac’s menu bar.
                </p>
            </template>
            <p v-else-if="device.offer" class="linked-linking__text">
                {{ device.removed ? linkErrorText('removed') : 'A computer is ready to link.' }}
            </p>
            <p v-else-if="device.offerStatus === 'checking'" class="linked-linking__text">Looking for your computer…</p>
            <p v-else class="linked-linking__text">
                <span v-if="device.removed">This device was removed. </span>
                In your Mac’s menu bar, choose <strong>OR3 → Link your device</strong>.
                Choose it again under <strong>Your devices</strong>.
            </p>
        </div>
        <UButton v-if="device.linking.step === 'code' || device.linking.step === 'connecting'" variant="ghost"
            color="neutral" class="linked-linking__button" @click="device.cancelLinking()">Cancel</UButton>
        <UButton v-else-if="device.offer" class="linked-linking__button" data-link @click="device.startLinking()">
            {{ device.linking.step === 'failed' ? 'Try again' : 'Link your device' }}
        </UButton>
        <p v-if="device.offer && device.linking.step !== 'code' && device.linking.step !== 'connecting'" class="linked-linking__trust">Only link devices on an OR3 site you trust.</p>
    </section>
</template>

<style scoped>
.linked-linking {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    padding: 1.25rem 0.75rem;
    text-align: center;
    color: var(--md-on-surface);
}
.linked-linking__title { margin: 0; font-size: 1.0625rem; font-weight: 600; }
.linked-linking__body { display: flex; flex-direction: column; align-items: center; gap: 0.5rem; }
.linked-linking__text { margin: 0; max-width: 18rem; font-size: 0.875rem; text-wrap: balance; }
.linked-linking__code {
    margin: 0;
    font-size: 2rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.08em;
    white-space: nowrap;
}
.linked-linking__button { min-height: calc(44px / var(--app-ui-zoom, 1)); padding-inline: 1.5rem; justify-content: center; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .linked-linking__button { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
.linked-linking__trust { margin: 0; font-size: 0.75rem; color: var(--md-on-surface-variant); text-wrap: balance; }
.linked-linking__hint { margin: 0; max-width: 18rem; font-size: 0.8125rem; color: var(--md-on-surface-variant); text-wrap: balance; }
</style>
