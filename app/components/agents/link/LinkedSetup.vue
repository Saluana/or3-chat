<script setup lang="ts">
/** Choosing how to unlock, once, straight after linking: a passkey first, otherwise a 6-digit PIN. */
import { computed, nextTick, onMounted, ref, useId } from 'vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { linkErrorText } from '../../../../packages/agent-link/src/contract';
import { canUsePasskey } from '../../../../packages/agent-link/src/secure/passkey';
import { isEasyPin } from '../../../../packages/agent-link/src/secure/pin';
import LinkedPinInput from './LinkedPinInput.vue';

const emit = defineEmits<{ done: [] }>();
const device = useLinkedDevice()!;
const ids = useId();
const step = ref<'passkey' | 'pin' | 'again'>('passkey');
const passkeys = ref(true);
const error = ref('');
let first = '';
const pin = ref<InstanceType<typeof LinkedPinInput>>();

async function go(next: typeof step.value) {
    step.value = next;
    await nextTick();
    pin.value?.clear();
    pin.value?.focus();
}
function usePin() {
    error.value = '';
    void go('pin');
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
    await save(value);
}
const title = computed(() => step.value === 'passkey' ? 'Choose how to unlock'
    : step.value === 'pin' ? 'Choose a 6-digit PIN' : 'Enter it again');
</script>

<template>
    <div class="linked-setup">
        <p :id="`${ids}-title`" class="linked-setup__title">{{ title }}</p>
        <p :id="`${ids}-note`" class="linked-setup__note" :class="{ 'linked-setup__note--error': error }"
            :role="error ? 'alert' : undefined">
            {{ error || (step === 'passkey' ? 'Use Face ID, Touch ID, Windows Hello or a security key.' : 'You’ll unlock with it before sending.') }}
        </p>
        <template v-if="step === 'passkey'">
            <UButton class="linked-setup__main" :loading="device.busy" :disabled="device.busy" @click="save()">Use a passkey</UButton>
            <button type="button" class="linked-setup__other" :disabled="device.busy" @click="usePin">Use a PIN instead</button>
        </template>
        <template v-else>
            <LinkedPinInput ref="pin" :label="title" :disabled="device.busy" :invalid="!!error"
                :describedby="`${ids}-note`" @complete="typed" />
            <button v-if="passkeys" type="button" class="linked-setup__other" :disabled="device.busy"
                @click="error = ''; step = 'passkey'">Use a passkey instead</button>
        </template>
    </div>
</template>

<style scoped>
.linked-setup { display: flex; flex-direction: column; align-items: center; gap: 0.5rem; width: 100%; text-align: center; }
.linked-setup__title { margin: 0; font-size: 0.9375rem; font-weight: 600; }
.linked-setup__note { margin: 0; font-size: 0.8125rem; color: var(--md-on-surface-variant); text-wrap: balance; }
.linked-setup__note--error { color: var(--md-error); }
.linked-setup__main { min-height: calc(44px / var(--app-ui-zoom, 1)); padding-inline: 1.5rem; justify-content: center; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .linked-setup__main { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
.linked-setup__other {
    min-height: calc(44px / var(--app-ui-zoom, 1));
    padding-inline: 0.75rem;
    font-size: 0.8125rem;
    text-decoration: underline;
    color: var(--md-on-surface-variant);
    cursor: pointer;
}
.linked-setup__other:focus-visible { outline: 2px solid var(--md-focus-ring, var(--md-primary)); border-radius: 8px; }
</style>
