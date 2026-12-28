<script setup lang="ts">
/** Choosing how to unlock, once, straight after linking: a passkey first, otherwise a 6-digit PIN. */
import { computed, nextTick, onMounted, ref, useId } from 'vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { linkErrorText } from '../../../../packages/agent-link/src/contract';
import { canUsePasskey } from '../../../../packages/agent-link/src/secure/passkey';
import { isEasyPin } from '../../../../packages/agent-link/src/secure/pin';
import LinkedPinInput from './LinkedPinInput.vue';
import { refocus } from './refocus';

const emit = defineEmits<{ done: [] }>();
const device = useLinkedDevice()!;
const ids = useId();
/** The same look as `canUsePasskey` takes, before it has loaded, so the first step never changes on the screen. */
const passkeys = ref(typeof globalThis.PublicKeyCredential === 'function');
const step = ref<'passkey' | 'pin' | 'again'>(passkeys.value ? 'passkey' : 'pin');
const error = ref('');
let first = '';
const pin = ref<InstanceType<typeof LinkedPinInput>>();
const root = ref<HTMLElement>();

async function go(next: typeof step.value) {
    if (next !== 'again') first = '';
    step.value = next;
    await nextTick();
    pin.value?.clear();
    pin.value?.focus();
}
function usePin() {
    error.value = '';
    void go('pin');
}
function usePasskey() {
    error.value = '';
    step.value = 'passkey';
    void refocus(root.value, '.linked-setup__main');
}
onMounted(async () => {
    passkeys.value = await canUsePasskey().catch(() => false);
    if (!passkeys.value) step.value = 'pin';
});

async function save(value?: string) {
    error.value = '';
    const result = await device.setUp(value, () => emit('done'));
    if (result.ok) return;
    error.value = linkErrorText(result.reason, device.hostName);
    if (value !== undefined) await go('pin');
    else void refocus(root.value, '.linked-setup__main');
}
async function typed(value: string) {
    error.value = '';
    if (step.value === 'pin') {
        if (isEasyPin(value)) {
            error.value = 'Choose a PIN that’s harder to guess.';
            return go('pin');
        }
        first = value;
        return go('again');
    }
    if (value !== first) {
        error.value = 'Those didn’t match. Try again.';
        return go('pin');
    }
    first = '';
    await save(value);
}
const title = computed(() => step.value === 'passkey' ? 'Choose how to unlock'
    : step.value === 'pin' ? 'Choose a 6-digit PIN' : 'Enter it again');
</script>

<template>
    <div ref="root" class="linked-setup">
        <p v-if="device.hostName" class="linked-setup__note">Linked to <strong>{{ device.hostName }}</strong></p>
        <p :id="`${ids}-title`" class="linked-setup__title">{{ title }}</p>
        <p :id="`${ids}-note`" class="linked-setup__note" :class="{ 'linked-setup__note--error': error }"
            :role="error ? 'alert' : undefined">
            {{ error || (step === 'passkey' ? 'Use a passkey to send messages and approve requests when allowed.' : 'This PIN unlocks sending. Approvals require a passkey.') }}
        </p>
        <div v-if="step === 'passkey'" class="linked-setup__choices">
            <UButton class="linked-setup__main" :loading="device.busy" :disabled="device.busy" @click="save()">Use a passkey</UButton>
            <UButton type="button" color="neutral" variant="ghost" class="linked-setup__other" :disabled="device.busy" @click="usePin">Use a PIN instead</UButton>
        </div>
        <template v-else>
            <LinkedPinInput ref="pin" :label="title" :disabled="device.busy" :invalid="!!error"
                :describedby="`${ids}-note`" @complete="typed" />
            <UButton v-if="step === 'again'" type="button" color="neutral" variant="ghost" class="linked-setup__other" :disabled="device.busy"
                @click="usePin">Change PIN</UButton>
            <UButton v-else-if="passkeys" type="button" color="neutral" variant="ghost" class="linked-setup__other" :disabled="device.busy"
                @click="usePasskey">Use a passkey instead</UButton>
        </template>
    </div>
</template>

<style scoped>
.linked-setup { display: flex; flex-direction: column; align-items: center; gap: 0.5rem; width: 100%; text-align: center; }
.linked-setup__title { margin: 0; font-size: 0.9375rem; font-weight: 600; }
.linked-setup__note { margin: 0; overflow-wrap: anywhere; font-size: 0.8125rem; color: var(--md-on-surface-variant); text-wrap: balance; }
.linked-setup__note--error { color: var(--md-error); }
.linked-setup__choices { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.25rem; }
.linked-setup__main, .linked-setup__other { min-height: 2.25rem; justify-content: center; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .linked-setup__main, .linked-setup__other { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
</style>
