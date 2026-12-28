<script setup lang="ts">
/** The unlock button, or PIN, or set up, or "blocked": whatever stands between this device and sending. */
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { linkErrorText, type ChallengeRefusal } from '../../../../packages/agent-link/src/contract';
import LinkedPinInput from './LinkedPinInput.vue';
import LinkedSetup from './LinkedSetup.vue';
import { refocus } from './refocus';

const { now } = defineProps<{
    title: string;
    /** The person just pressed Unlock, so a passkey or macOS asks straight away, and a PIN can be typed. */
    now?: boolean;
}>();
const emit = defineEmits<{ unlocked: [] }>();
const device = useLinkedDevice()!;
const ids = useId();
const iconLock = useIcon('ui.lock');

/** Setting up unlocks the device before it answers, and this stays put until it has. */
const setup = ref(device.lock?.state === 'setup');
watch(() => [device.lock?.state, device.busy] as const, ([state, busy]) => {
    if (!busy) setup.value = state === 'setup';
});
const method = computed(() => device.lock?.state === 'locked' || device.lock?.state === 'unlocked' ? device.lock.method : undefined);
const triesLeft = computed(() => device.lock?.state === 'locked' ? device.lock.triesLeft : undefined);
const tries = computed(() => triesLeft.value === undefined ? ''
    : `${triesLeft.value} ${triesLeft.value === 1 ? 'try' : 'tries'} left.`);

const failed = ref<ChallengeRefusal | 'host_unreachable' | ''>('');
const error = computed(() => !failed.value ? ''
    : failed.value === 'wrong_pin' ? [linkErrorText('wrong_pin'), tries.value].filter(Boolean).join(' ')
    : linkErrorText(failed.value, device.hostName));
const pin = ref<InstanceType<typeof LinkedPinInput>>();
const root = ref<HTMLElement>();

async function unlock(value?: string) {
    if (device.busy) return;
    failed.value = '';
    const result = await device.unlock(value, () => emit('unlocked'));
    if (result.ok) return;
    failed.value = result.reason;
    void refocus(root.value, '.linked-unlock__button');
    await nextTick();
    pin.value?.clear();
    pin.value?.focus();
}
onMounted(() => {
    if (!now) return;
    if (method.value === 'passkey' || method.value === 'mac') void unlock();
    else if (method.value === 'pin') void nextTick(() => pin.value?.focus());
});
</script>

<template>
    <div ref="root" class="linked-unlock" :data-state="setup ? 'setup' : device.lock?.state">
        <p v-if="device.lock?.state === 'blocked'" class="linked-unlock__blocked" role="status">
            {{ linkErrorText('blocked', device.hostName) }}
        </p>
        <LinkedSetup v-else-if="setup" @done="emit('unlocked')" />
        <template v-else-if="method === 'passkey' || method === 'mac'">
            <button type="button" class="linked-unlock__button" :disabled="device.busy"
                :aria-describedby="error ? `${ids}-note` : undefined" @click="unlock()">
                <UIcon :name="iconLock" class="size-4 shrink-0" aria-hidden="true" />
                <span>{{ device.busy ? 'Unlocking…' : title }}<small>{{ method === 'mac' ? 'Confirm on this Mac' : 'Use your passkey' }}</small></span>
            </button>
            <p v-if="error" :id="`${ids}-note`" class="linked-unlock__note linked-unlock__note--error" role="alert">{{ error }}</p>
        </template>
        <template v-else-if="method === 'pin'">
            <p class="linked-unlock__title">
                <UIcon :name="iconLock" class="size-4 shrink-0" aria-hidden="true" />
                <span>{{ title }}<small>Enter your 6-digit PIN</small></span>
            </p>
            <LinkedPinInput ref="pin" :label="`PIN. ${title}`" :disabled="device.busy" :invalid="!!error"
                :describedby="`${ids}-note`" @complete="unlock" />
            <p :id="`${ids}-note`" class="linked-unlock__note" :class="{ 'linked-unlock__note--error': error }"
                :role="error ? 'alert' : undefined">{{ error || tries }}</p>
        </template>
        <p v-else class="linked-unlock__note" role="status">Reconnecting to {{ device.hostName }}…</p>
    </div>
</template>

<style scoped>
.linked-unlock { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.375rem; width: 100%; text-align: center; }
.linked-unlock small { display: block; color: var(--md-on-surface-variant); font-size: 0.8125rem; font-weight: 400; }
.linked-unlock__title { display: flex; align-items: center; gap: 0.5rem; margin: 0; font-size: 0.875rem; font-weight: 600; }
.linked-unlock__button {
    display: flex;
    flex: 1;
    align-self: stretch;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    min-height: 3.5rem;
    border-radius: var(--md-border-radius);
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--md-on-surface);
    cursor: pointer;
}
.linked-unlock__button:disabled { cursor: default; }
.linked-unlock__button:hover:enabled { background: var(--md-surface-hover); }
.linked-unlock__button:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: calc(-1 * var(--app-focus-ring-width)); }
.linked-unlock__note, .linked-unlock__blocked { margin: 0; font-size: 0.8125rem; color: var(--md-on-surface-variant); text-wrap: balance; }
.linked-unlock__note:empty { display: none; }
.linked-unlock__note--error { color: color-mix(in srgb, var(--md-error) 76%, var(--md-on-surface)); }
.linked-unlock__blocked { padding-block: 0.75rem; color: var(--md-on-surface); }
</style>
