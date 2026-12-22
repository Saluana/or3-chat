<template>
    <AppModal
        v-model:open="isOpen"
        size="md"
        :title="modalTitle"
        :description="admin ? 'Register an admin or custom server-side webhook.' : 'Register a webhook for curated workspace events.'"
        :ui="{
            overlay: 'z-[60]',
            content: 'webhook-dialog z-[70]',
        }"
    >
        <template #default>
            <div class="space-y-5">
                <!-- Error banner -->
                <UAlert
                    v-if="formError"
                    color="error"
                    title="Unable to save webhook"
                    :description="formError === 'Unable to save webhook' ? undefined : formError"
                />

                <!-- Signing secret reveal (post-create) -->
                <div
                    v-if="revealedSecret"
                    ref="secretPanel"
                    tabindex="-1"
                    class="outline-none rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[color:var(--md-primary)] bg-[var(--md-primary)]/8 p-4"
                >
                    <div class="flex flex-wrap items-center justify-between gap-3">
                        <div class="min-w-0 flex-1">
                            <div class="text-sm font-semibold text-[var(--md-on-surface)]">
                                Save this signing secret now
                            </div>
                            <div class="mt-0.5 text-xs text-[var(--md-on-surface)] opacity-70">
                                It is shown only once and cannot be retrieved again.
                            </div>
                        </div>
                        <UButton
                            size="sm"
                            variant="outline"
                            color="primary"
                            @click="copySecret"
                        >
                            Copy
                        </UButton>
                    </div>
                    <pre
                        class="mt-3 overflow-auto rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[color:var(--md-outline-variant)] bg-[var(--md-surface-container-low)] p-3 text-xs leading-relaxed text-[var(--md-on-surface)]"
                    >{{ revealedSecret }}</pre>
                </div>

                <!-- Target URL -->
                <fieldset class="space-y-1.5">
                    <label :for="`${formId}-url`" class="block text-xs font-semibold uppercase tracking-wider text-[var(--md-on-surface)] opacity-60">
                        Target URL
                    </label>
                    <UInput
                        v-model="url"
                        :id="`${formId}-url`"
                        :aria-describedby="urlValidationMessage ? `${formId}-url-error` : undefined"
                        variant="modal"
                        placeholder="https://example.com/webhooks/or3"
                    />
                    <p
                        v-if="urlValidationMessage"
                        :id="`${formId}-url-error`"
                        class="text-xs text-[var(--md-error)]"
                    >
                        {{ urlValidationMessage }}
                    </p>
                </fieldset>

                <!-- Label -->
                <fieldset class="space-y-1.5">
                    <label :for="`${formId}-label`" class="block text-xs font-semibold uppercase tracking-wider text-[var(--md-on-surface)] opacity-60">
                        Label
                    </label>
                    <UInput
                        v-model="label"
                        :id="`${formId}-label`"
                        variant="modal"
                        placeholder="My webhook"
                        :maxlength="100"
                    />
                </fieldset>

                <!-- Events -->
                <fieldset class="space-y-2">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <label class="text-xs font-semibold uppercase tracking-wider text-[var(--md-on-surface)] opacity-60">
                            Events
                        </label>
                        <div class="flex items-center gap-1">
                            <UButton
                                size="xs"
                                variant="ghost"
                                color="neutral"
                                @click="selectAllEvents"
                            >
                                Select All
                            </UButton>
                            <UButton
                                size="xs"
                                variant="ghost"
                                color="neutral"
                                @click="selectedEvents = []"
                            >
                                Clear
                            </UButton>
                        </div>
                    </div>

                    <div
                        class="webhook-event-list max-h-64 space-y-1.5 overflow-y-auto rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[color:var(--md-outline-variant)] bg-[var(--md-surface-container-low)] p-2"
                    >
                        <label
                            v-for="item in eventOptions"
                            :key="item.value"
                            class="group flex cursor-pointer items-start gap-3 rounded-[var(--md-border-radius-small,var(--md-border-radius))] border-[length:var(--md-border-width)] border-[color:var(--md-outline-variant)]/40 bg-[var(--md-surface)] px-3 py-2.5 transition-[color,background-color,border-color,box-shadow] hover:border-[color:var(--md-primary)]/40 hover:bg-[var(--md-primary)]/5"
                            :class="selectedEvents.includes(item.value) ? 'border-[color:var(--md-primary)]/60 bg-[var(--md-primary)]/8 ring-1 ring-inset ring-[var(--md-primary)]/30' : ''"
                        >
                            <UCheckbox
                                :model-value="selectedEvents.includes(item.value)"
                                size="sm"
                                class="mt-0.5"
                                @update:model-value="toggleEvent(item.value)"
                            />
                            <div class="min-w-0 flex-1">
                                <div class="text-sm font-medium text-[var(--md-on-surface)]">
                                    {{ item.value }}
                                </div>
                                <div class="mt-0.5 text-xs text-[var(--md-on-surface)] opacity-60 leading-snug">
                                    {{ item.description }}
                                </div>
                            </div>
                        </label>
                    </div>
                </fieldset>

                <!-- Admin-only: custom hooks + workspace scope -->
                <template v-if="admin">
                    <details
                        class="group rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[color:var(--md-outline-variant)] bg-[var(--md-surface-container-low)] open:bg-[var(--md-surface)]"
                    >
                        <summary class="cursor-pointer select-none px-4 py-3 text-sm font-semibold text-[var(--md-on-surface)]">
                            Custom server-side hooks
                        </summary>
                        <div class="border-t-[length:var(--md-border-width-subtle,var(--md-border-width,1px))] border-t-[color:var(--md-outline-variant)] px-4 py-3">
                            <p class="mb-3 text-xs text-[var(--md-on-surface)] opacity-60 leading-snug">
                                Subscribe to arbitrary Nitro server hook names. Payload schemas are not guaranteed stable.
                            </p>
                            <div class="space-y-2">
                                <div
                                    v-for="(hook, index) in customHooks"
                                    :key="hook.id"
                                    class="flex items-center gap-2"
                                >
                                    <UInput
                                        :model-value="hook.name"
                                        :aria-label="`Custom hook ${index + 1}`"
                                        class="flex-1"
                                        size="sm"
                                        placeholder="db.messages.create:action:after"
                                        @update:model-value="updateCustomHook(index, $event)"
                                    />
                                    <UButton
                                        size="xs"
                                        variant="ghost"
                                        color="error"
                                        @click="removeCustomHook(index)"
                                    >
                                        Remove
                                    </UButton>
                                </div>
                                <UButton
                                    size="sm"
                                    variant="outline"
                                    color="neutral"
                                    @click="addCustomHook"
                                >
                                    + Add hook
                                </UButton>
                            </div>
                        </div>
                    </details>

                    <fieldset class="space-y-1.5">
                        <label class="block text-xs font-semibold uppercase tracking-wider text-[var(--md-on-surface)] opacity-60">
                            Workspace Scope
                        </label>
                        <USelectMenu
                            v-model="workspaceFilter"
                            aria-label="Workspace scope"
                            :items="workspaceOptions"
                            value-key="value"
                            label-key="label"
                        />
                    </fieldset>
                </template>
            </div>
        </template>

        <template #footer>
            <div class="flex items-center justify-end gap-2.5">
                <UButton
                    variant="ghost"
                    color="neutral"
                    size="modal"
                    @click="closeModal"
                >
                    {{ revealedSecret && !props.webhook ? 'Done' : 'Cancel' }}
                </UButton>
                <UButton
                    v-if="!revealedSecret"
                    color="primary"
                    size="modal"
                    :loading="saving"
                    @click="submit"
                >
                    {{ props.webhook ? 'Save Changes' : 'Create Webhook' }}
                </UButton>
            </div>
        </template>
    </AppModal>
</template>

<script setup lang="ts">
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';

import AppModal from '~/components/ui/AppModal.vue';
import {
    ADMIN_WEBHOOK_EVENT_DESCRIPTIONS,
    ADMIN_WEBHOOK_EVENT_TYPES,
    WEBHOOK_EVENT_DESCRIPTIONS,
    WEBHOOK_EVENT_TYPES,
} from '~~/shared/webhooks/event-types';
import type {
    ManagedWebhook,
    ManagedWorkspaceOption,
} from './types';

const props = defineProps<{
    admin?: boolean;
    webhook?: ManagedWebhook | null;
    workspaces?: ManagedWorkspaceOption[];
}>();

const emit = defineEmits<{
    saved: [webhook: ManagedWebhook];
}>();

const isOpen = defineModel<boolean>('open', { default: false });
const formId = useId();
const toast = useToast();
const { getMessage } = useApiError();

// Only translate known server validation outcomes; never render response text.
const webhookSaveErrors: Record<string, string> = {
    'Webhook URL cannot target a private IP': 'Webhook URLs cannot use private or local addresses.',
    'Webhook URL could not be resolved': 'The webhook hostname could not be resolved.',
    'Webhook URL must use HTTPS': 'Use an HTTPS URL for this webhook.',
    'Invalid webhook URL': 'Enter a valid webhook URL.',
    'Webhook limit exceeded': 'You have reached the webhook limit. Delete a webhook you no longer use, then try again.',
    'Invalid or reserved custom hook name': 'Enter a custom hook name such as db.messages.create:action:after.',
};
function webhookSaveError(error: unknown): string {
    if (error && typeof error === 'object') {
        const response = error as { statusCode?: unknown; data?: { statusMessage?: unknown } };
        const status = response.data?.statusMessage;
        if (response.statusCode === 400 && typeof status === 'string' && Object.hasOwn(webhookSaveErrors, status)) {
            return webhookSaveErrors[status]!;
        }
    }
    return getMessage(error, 'Unable to save webhook');
}

const url = ref('');
const label = ref('');
const selectedEvents = ref<string[]>([]);
let nextHookId = 0;
const makeHook = (name: string) => ({ id: nextHookId++, name });
const customHooks = ref<ReturnType<typeof makeHook>[]>([]);
// The select menu cannot hold an empty value.
const ALL_WORKSPACES = 'all';
const workspaceFilter = ref<string>(ALL_WORKSPACES);
const saving = ref(false);
const formError = ref<string | null>(null);
const revealedSecret = ref<string | null>(null);
const secretPanel = ref<HTMLElement | null>(null);

const eventOptions = computed(() => {
    if (props.admin) {
        return ADMIN_WEBHOOK_EVENT_TYPES.map((value) => ({
            value,
            description: ADMIN_WEBHOOK_EVENT_DESCRIPTIONS[value],
        }));
    }

    return WEBHOOK_EVENT_TYPES.map((value) => ({
        value,
        description: WEBHOOK_EVENT_DESCRIPTIONS[value],
    }));
});

const workspaceOptions = computed(() => {
    const options = [
        { label: 'All workspaces', value: ALL_WORKSPACES },
        ...(props.workspaces ?? []).map((workspace) => ({
            label: workspace.name,
            value: workspace.id,
        })),
    ];
    // Only the first page of workspaces is listed.
    const current = props.webhook?.workspace_id;
    if (current && !options.some(({ value }) => value === current)) {
        options.push({ label: current, value: current });
    }
    return options;
});

const modalTitle = computed(() =>
    props.webhook
        ? props.admin
            ? 'Edit Admin Webhook'
            : 'Edit Webhook'
        : props.admin
          ? 'Create Admin Webhook'
          : 'Create Webhook'
);

const urlValidationMessage = computed(() => {
    const trimmed = url.value.trim();
    if (!trimmed) {
        return null;
    }

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return 'Only HTTP and HTTPS URLs are supported.';
        }
        if (parsed.username || parsed.password) {
            return 'Remove the username and password from the URL.';
        }
        return null;
    } catch {
        return 'Enter a valid URL.';
    }
});

function resetFromProps() {
    url.value = props.webhook?.url ?? '';
    label.value = props.webhook?.label ?? '';
    selectedEvents.value = [...(props.webhook?.events ?? [])];
    customHooks.value = props.admin && props.webhook
        ? props.webhook.custom_hooks.map(makeHook)
        : [];
    workspaceFilter.value = props.webhook?.workspace_id ?? ALL_WORKSPACES;
    formError.value = null;
    revealedSecret.value = null;
}

function closeModal() {
    isOpen.value = false;
}

function toggleEvent(eventType: string) {
    if (selectedEvents.value.includes(eventType)) {
        selectedEvents.value = selectedEvents.value.filter(
            (value) => value !== eventType
        );
        return;
    }

    selectedEvents.value = [...selectedEvents.value, eventType];
}

function selectAllEvents() {
    selectedEvents.value = eventOptions.value.map((item) => item.value);
}

function addCustomHook() {
    customHooks.value.push(makeHook(''));
}

function updateCustomHook(index: number, value: string | number) {
    const hook = customHooks.value[index];
    if (hook) hook.name = String(value);
}

function removeCustomHook(index: number) {
    customHooks.value = customHooks.value.filter(
        (_entry, currentIndex) => currentIndex !== index
    );
}

async function copySecret() {
    if (!revealedSecret.value) {
        return;
    }

    try {
        await navigator.clipboard.writeText(revealedSecret.value);
    } catch {
        toast.add({
            title: 'Copy failed',
            description: 'Select the signing secret and copy it yourself.',
            color: 'error',
        });
        return;
    }
    toast.add({
        title: 'Signing secret copied',
        color: 'success',
    });
}

function validateForm(): string | null {
    if (!url.value.trim()) {
        return 'Webhook URL is required.';
    }
    if (urlValidationMessage.value) {
        return urlValidationMessage.value;
    }

    const normalizedCustomHooks = customHooks.value
        .map(({ name }) => name.trim())
        .filter(Boolean);

    if (selectedEvents.value.length === 0 && normalizedCustomHooks.length === 0) {
        return 'Select at least one event or add a custom hook.';
    }

    const invalidCustomHook = normalizedCustomHooks.find(
        (value) =>
            !value.includes(':action:') && !value.includes(':filter:')
    );
    if (invalidCustomHook) {
        return 'Custom hook names must include :action: or :filter:.';
    }

    return null;
}

let formRevision = 0;
onBeforeUnmount(() => { formRevision++; });
async function submit() {
    if (saving.value || !isOpen.value) return;
    const request = formRevision;
    const invalid = validateForm();
    // The URL field already shows its own message beneath the input.
    formError.value = invalid === urlValidationMessage.value ? null : invalid;
    if (invalid) {
        return;
    }

    saving.value = true;

    const basePath = props.admin ? '/api/admin/webhooks' : '/api/webhooks';
    const body: Record<string, unknown> = {
        url: url.value.trim(),
        label: label.value.trim(),
        events: selectedEvents.value,
    };

    if (props.admin) {
        body.custom_hooks = customHooks.value
            .map(({ name }) => name.trim())
            .filter(Boolean);
        body.workspace_id = workspaceFilter.value === ALL_WORKSPACES ? null : workspaceFilter.value;
    }

    try {
        if (props.webhook) {
            const response = await $fetch<{ webhook: ManagedWebhook }, `${typeof basePath}/${string}`>(
                `${basePath}/${props.webhook.id}`,
                {
                    method: 'PATCH',
                    headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT, 'Content-Type': 'application/json' },
                    body,
                    credentials: 'include',
                }
            );
            if (request !== formRevision) return;
            emit('saved', response.webhook);
            isOpen.value = false;
            return;
        }

        const response = await $fetch<{
            webhook: ManagedWebhook;
            signing_secret: string;
        }, typeof basePath>(basePath, {
            method: 'POST',
            headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT, 'Content-Type': 'application/json' },
            body,
            credentials: 'include',
        });

        if (request !== formRevision) return;
        // The revealed signing secret confirms creation in place.
        revealedSecret.value = response.signing_secret;
        emit('saved', response.webhook);
        // The submit button sits below a long form. Bring the secret into view.
        await nextTick();
        secretPanel.value?.focus();
    } catch (error: unknown) {
        if (request === formRevision) formError.value = webhookSaveError(error);
    } finally {
        if (request === formRevision) saving.value = false;
    }
}

watch(
    [isOpen, () => props.webhook?.id, () => props.admin],
    ([open]) => {
        if (open) {
            formRevision++;
            saving.value = false;
            resetFromProps();
        }
    },
    { immediate: true, flush: 'sync' }
);
</script>
