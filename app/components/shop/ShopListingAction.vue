<script setup lang="ts">
/** The next step for a prompt or connector. What the person already has is known only in their browser. */
import { computed, onMounted, ref } from 'vue';
import { until } from '@vueuse/core';
import { useConnectors } from '~/composables/connectors/useConnectors';
import { useConnectorIntent } from '~/composables/connectors/useConnectorIntent';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useViewOnlyAccess, VIEW_ONLY_NOTICE } from '~/composables/auth/useViewOnlyAccess';
import { useSystemPromptsModal } from '~/composables/chat/useSystemPromptsModal';
import { copyPrompt, usePromptCopies } from '~/composables/shop/usePromptCopies';
import { getActiveWorkspaceId } from '~/db/client';
import type { ShopConnectorSettings } from '~~/shared/shop/listings';
import type { ShopListing } from '~~/shared/shop/view';

const props = defineProps<{
    item: ShopListing;
    /** Undefined while the page is loading. */
    promptText?: string;
    detailFailed?: boolean;
    /** On a page of its own, opening something goes to the workspace first. */
    standalone?: boolean;
}>();
const emit = defineEmits<{ refresh: [] }>();

const route = useRoute();
const router = useRouter();
const session = useSessionContext();
const promptCopies = usePromptCopies();
const promptsModal = useSystemPromptsModal();
const { supported, ready, error, connectors, canManage, cloudPlanRequired, reloadCloudConnectors, cloudMode } = useConnectors();
const connectorIntent = useConnectorIntent();
const viewOnly = useViewOnlyAccess();
const dashboardEnabled = useOr3Config().features.dashboard.enabled;
const workspaceId = computed(() => session.data.value?.session?.workspace?.id);
const mounted = ref(false);
const busy = ref(false);
const message = ref('');
onMounted(() => { mounted.value = true; });

const copyId = computed(() => promptCopies.value.get(props.item.pluginId));
const saved = computed(() => {
    const { item } = props;
    return item.kind === 'connector' ? connectors.value.find((row) => !row.retired && row.url === item.connector.url) : undefined;
});

interface Step { label?: string; note?: string; quiet?: boolean; loading?: boolean; to?: string; run?: () => unknown }
const step = computed((): Step => {
    const { item, promptText } = props;
    if (!mounted.value) return { loading: true };
    if (item.kind === 'prompt') {
        if (copyId.value) return { label: 'Open prompt', quiet: true, note: 'Added to System prompts in this workspace. Choose it in any chat.', run: openPrompt };
        if (!item.listed) return { note: 'This prompt is no longer in the Shop.' };
        if (viewOnly.value) return { note: VIEW_ONLY_NOTICE };
        if (promptText === undefined && props.detailFailed)
            return { label: 'Try again', quiet: true, note: 'Couldn’t load this prompt.', run: () => emit('refresh') };
        return { label: 'Add prompt', loading: promptText === undefined, run: addPrompt };
    }
    if (!ready.value) return { loading: true };
    if (cloudPlanRequired.value) return { label: 'Upgrade', to: '/billing', note: 'Connectors need Cloud access.' };
    if (!supported.value || !dashboardEnabled) return { note: 'You can’t use connectors in this workspace.' };
    if (error.value && cloudMode.value) return { label: 'Try again', quiet: true, note: error.value, run: reloadCloudConnectors };
    if (saved.value) {
        return saved.value.status === 'ready'
            ? { label: 'Open connector', quiet: true, note: 'Ready to use in this workspace.', run: openSaved }
            : { label: 'Finish connecting', note: 'Already in this workspace. Finish connecting to use it in chats.', run: openSaved };
    }
    if (!item.listed) return { note: 'This connector is no longer in the Shop.' };
    if (!canManage.value) return { note: 'Ask a workspace owner to add this connector. Then you can use it here.' };
    return { label: 'Connect', run: connect };
});

async function addPrompt(): Promise<void> {
    const { item, promptText } = props;
    if (promptText === undefined || copyId.value) return;
    if (!workspaceId.value || getActiveWorkspaceId() !== workspaceId.value) {
        message.value = 'Your workspace is still loading. Try again in a moment.';
        return;
    }
    await copyPrompt(item, promptText);
    // Stay busy until the copy is visible, so another press cannot make a second one.
    await until(copyId).toBeTruthy({ timeout: 3_000 });
}

async function openPrompt(): Promise<void> {
    const promptId = copyId.value;
    if (props.standalone) {
        const failure = await router.push('/chat');
        if (failure) throw failure;
    }
    promptsModal.open({ mode: 'edit', promptId });
}

async function openConnectors(target: { add: { name: string } & ShopConnectorSettings } | { openId: string }): Promise<void> {
    connectorIntent.value = { workspaceId: workspaceId.value, ...target };
    const query = { dashboard: 'core:connectors', page: 'connectors' };
    try {
        const failure = await router.push(props.standalone ? { path: '/chat', query } : { query: { ...route.query, ...query } });
        if (failure) throw failure;
    } catch (error) {
        // Otherwise the Connectors page would act on it the next time it opens.
        connectorIntent.value = null;
        throw error;
    }
}
function connect() {
    const { item } = props;
    if (item.kind === 'connector') return openConnectors({ add: { name: item.name, ...item.connector } });
}
const openSaved = () => openConnectors({ openId: saved.value!.id });

async function run(): Promise<void> {
    if (busy.value) return;
    busy.value = true;
    message.value = '';
    const { run } = step.value;
    try {
        await run?.();
    } catch {
        message.value = run === openPrompt ? 'Couldn’t open this prompt. Try again.'
            : run === addPrompt ? 'The prompt wasn’t added. Try again.' : 'That didn’t open. Try again.';
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <div class="flex min-w-0 flex-col items-stretch gap-2" data-testid="shop-action">
        <UButton
            v-if="step.label || step.loading"
            size="lg"
            block
            :to="step.to"
            :color="step.quiet ? 'neutral' : 'primary'"
            :variant="step.quiet ? 'outline' : 'solid'"
            :loading="busy || step.loading"
            :aria-label="step.label ? `${step.label}: ${item.name}` : undefined"
            @click="run"
        >
            {{ step.label ?? 'Loading…' }}
        </UButton>
        <p role="status" class="text-sm text-(--ui-text-muted) empty:hidden" data-testid="shop-action-message">{{ message || step.note }}</p>
    </div>
</template>
