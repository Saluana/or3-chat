<script setup lang="ts">
import { nextTick, onMounted, ref, useId } from 'vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { linkErrorText } from '../../../../packages/agent-link/src/contract';
import { canUsePasskey } from '../../../../packages/agent-link/src/secure/passkey';
import LinkedPinInput from './LinkedPinInput.vue';

const device = useLinkedDevice()!;
const available = ref(false);
const step = ref<'start' | 'pin' | 'create' | 'done'>('start');
const error = ref('');
const note = useId();
const pin = ref<InstanceType<typeof LinkedPinInput>>();

onMounted(async () => {
    if (device.lock && 'method' in device.lock && device.lock.method === 'pin')
        available.value = await canUsePasskey().catch(() => false);
});

async function enterPin() {
    step.value = 'pin';
    await nextTick();
    pin.value?.focus();
}

async function request(value: string) {
    error.value = '';
    pin.value?.clear();
    const result = await device.requestPasskey(value);
    if (result.ok) step.value = 'create';
    else {
        error.value = result.reason === 'not_confirmed' ? `Not approved on ${device.hostName}. Your PIN still works.`
            : linkErrorText(result.reason, device.hostName);
        if (result.reason === 'wrong_pin') await enterPin();
        else step.value = 'start';
    }
}

// Keep registration on its own tap for Safari, after the person at the computer has agreed.
async function create() {
    const result = await device.setUp();
    if (result.ok) step.value = 'done';
    else {
        error.value = linkErrorText(result.reason, device.hostName);
        step.value = 'start';
    }
}
</script>

<template>
    <div v-if="available && (step === 'done' || (device.lock && 'method' in device.lock && device.lock.method === 'pin'))" class="flex flex-col items-start gap-2 px-2 pb-2 text-sm">
        <p v-if="error" role="alert" class="text-(--md-error)">{{ error }}</p>
        <UButton v-if="step === 'start'" size="sm" color="neutral" variant="soft" :disabled="device.busy"
            @click="error = ''; enterPin()">Use a passkey</UButton>
        <p v-else-if="step === 'done'" role="status">Passkey saved. You can now turn on approvals in Your devices on {{ device.hostName }}.</p>
        <template v-else>
            <template v-if="step === 'pin'">
                <p :id="note" role="status">{{ device.busy ? `Confirm on ${device.hostName}.` : 'Enter your PIN to replace it with a passkey.' }}</p>
                <LinkedPinInput ref="pin" label="Current PIN" :describedby="note" :disabled="device.busy" :invalid="!!error" @complete="request" />
            </template>
            <div class="flex gap-2">
                <UButton v-if="step === 'create'" size="sm" :loading="device.busy" @click="create">Create passkey</UButton>
                <UButton size="sm" color="neutral" variant="ghost" :disabled="device.busy" @click="error = ''; step = 'start'">Cancel</UButton>
            </div>
        </template>
    </div>
</template>
