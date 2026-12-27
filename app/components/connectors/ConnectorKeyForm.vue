<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId } from 'vue';
import { useConnectors, type ConnectorStatus } from '~/composables/connectors/useConnectors';
import { connectorCheckMessage, connectorErrorMessage } from './connector-status';

/** Reconnects one connector, asking for its key when it needs one. */
const props = defineProps<{
    connector: { id: string; name: string; revision: string; status: ConnectorStatus; requiresKey: boolean; missingKey: boolean; cloud?: boolean; anonymous?: boolean; signIn?: boolean; grant?: string | null; disconnectPending?: boolean };
    size?: 'xs' | 'sm';
    replace?: boolean;
}>();

// A passing check removes this form, often before `reconnect` returns, so leaving while in use
// tells the parent to move focus somewhere that still exists.
const emit = defineEmits<{ leave: []; closeReplace: [] }>();
const form = ref<HTMLFormElement | null>(null);

const { reconnect, signInConnector } = useConnectors();
const usingKey = ref(false);
const key = ref('');
const busy = ref(false);
const message = ref('');
const errorId = useId();
const replacement = props.replace && props.connector.cloud && props.connector.grant
    ? { revision: props.connector.revision, grant: props.connector.grant }
    : undefined;
// A disconnect clears this tab's key; a passing check keeps it for the session.
const cloudRetry = computed(() => props.connector.cloud &&
    (props.connector.status === 'vault-unavailable' || props.connector.status === 'temporary-failure'));
const askForKey = computed(() => props.replace || (props.connector.cloud
    ? !props.connector.anonymous && !cloudRetry.value && (!props.connector.signIn || usingKey.value)
    : props.connector.missingKey
    || (props.connector.status === 'disconnected' && props.connector.requiresKey)));
const label = computed(() => props.replace ? 'Save new key' : props.connector.cloud
    ? cloudRetry.value ? `Retry ${props.connector.name}`
        : props.connector.anonymous ? `Reconnect ${props.connector.name}`
        : askForKey.value ? `Save key for ${props.connector.name}` : `Sign in to ${props.connector.name}`
    : props.connector.status === 'disconnected' ? `Reconnect ${props.connector.name}`
    : props.connector.status === 'temporary-failure' ? `Try ${props.connector.name} again` : `Connect ${props.connector.name}`);

async function switchMethod() {
    if (busy.value) return;
    usingKey.value = !usingKey.value;
    key.value = '';
    message.value = '';
    await nextTick();
    form.value?.querySelector<HTMLElement>(askForKey.value ? 'input' : 'button[type="submit"]')?.focus();
}

async function submit() {
    if (busy.value || (askForKey.value && !key.value.trim())) return;
    busy.value = true;
    message.value = '';
    try {
        if (props.connector.cloud && props.connector.signIn && !cloudRetry.value && !askForKey.value) {
            await signInConnector(props.connector.id);
            return;
        }
        const status = await reconnect(props.connector.id, {
            revision: props.connector.revision,
            ...(askForKey.value ? { key: key.value } : {}),
            replacement,
        });
        if (status === 'ready') {
            key.value = '';
            if (props.replace) emit('closeReplace');
        } else message.value = connectorCheckMessage(status, props.connector.name, askForKey.value);
    } catch (error) {
        message.value = connectorErrorMessage(error, `Couldn’t connect ${props.connector.name}. Try again.`);
    } finally {
        if (props.connector.cloud) key.value = '';
        busy.value = false;
    }
}

onBeforeUnmount(() => {
    // Disabled controls drop focus to the body; never take it from a control the user moved to.
    const active = document.activeElement;
    if (form.value?.contains(active) || (busy.value && (!active || active === document.body))) emit('leave');
});
</script>

<template>
    <form ref="form" class="connector-key-form" @submit.prevent="submit">
        <div class="flex min-w-0 flex-wrap gap-2">
            <UInput
                v-if="askForKey"
                v-model="key"
                type="password"
                autocomplete="off"
                spellcheck="false"
                :size="size ?? 'sm'"
                :aria-label="`Key for ${connector.name}`"
                placeholder="Key"
                class="min-w-0 flex-[1_1_9rem]"
                :disabled="busy"
                :aria-invalid="message ? true : undefined"
                :aria-describedby="message ? errorId : undefined"
                @update:model-value="message = ''"
            />
            <UButton
                type="submit"
                :size="size ?? 'sm'"
                :label="label"
                :loading="busy"
                :disabled="askForKey && !key.trim()"
                class="max-w-full whitespace-normal wrap-anywhere"
            />
            <UButton v-if="replace" type="button" :size="size ?? 'sm'" variant="ghost"
                color="neutral" label="Cancel" :disabled="busy" @click="emit('closeReplace')" />
            <UButton
                v-if="!replace && connector.cloud && connector.signIn && !connector.anonymous && !cloudRetry"
                type="button"
                :size="size ?? 'sm'"
                variant="ghost"
                color="neutral"
                :label="usingKey ? 'Use sign-in instead' : 'Use a key instead'"
                :disabled="busy"
                @click="switchMethod"
            />
        </div>
        <p v-if="message" :id="errorId" role="alert" class="mt-1.5 text-xs text-[var(--md-error)]">{{ message }}</p>
    </form>
</template>
