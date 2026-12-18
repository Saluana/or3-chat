<template>
    <div class="or3-action-menu p-1 w-56 max-w-[calc(100vw-2rem)]">
        <UButton
            v-if="canOpenInNewTab"
            v-bind="actionButtonProps('open-tab')"
            class="w-full justify-start"
            @click.stop="actionsOpen = false; emit('open-tab')"
        >
            Open in new tab
        </UButton>
        <UButton
            v-if="!isMobile"
            v-bind="actionButtonProps('open-pane')"
            class="w-full justify-start"
            :disabled="!canOpenInNewPane"
            :title="
                canOpenInNewPane
                    ? 'Open in new pane'
                    : 'Maximum pane limit reached'
            "
            @click.stop="actionsOpen = false; emit('open-pane')"
        >
            Open in new pane
        </UButton>
        <UButton
            v-bind="actionButtonProps('rename')"
            class="w-full justify-start"
            @click="actionsOpen = false; emit('rename', item)"
        >
            {{ item.family?.kind === 'group-header' && item.family.originalId ? 'Rename original conversation' : 'Rename' }}
        </UButton>
        <UButton
            v-bind="actionButtonProps('pin')"
            class="w-full justify-start"
            @click="togglePin"
        >
            {{ pinned ? 'Unpin' : 'Pin' }}
        </UButton>
        <UButton
            v-bind="actionButtonProps('add-to-project')"
            class="w-full justify-start"
            @click="actionsOpen = false; emit('add-to-project', item)"
        >
            Add to project
        </UButton>
        <UButton
            v-bind="actionButtonProps('delete')"
            class="w-full justify-start text-[var(--md-error)] hover:bg-[var(--md-error)]/10"
            @click="actionsOpen = false; emit('delete', item)"
        >
            {{ item.family?.kind === 'group-header' && item.family.originalId ? 'Delete original conversation' : 'Delete' }}
        </UButton>

        <!-- Plugin actions -->
        <div
            v-if="extraActions.length > 0"
            class="my-1 border-t border-[color:var(--md-border-color)]/30"
        />
        <template
            v-for="action in extraActions"
            :key="action.id"
        >
            <UButton
                v-bind="actionButtonProps('extra')"
                :icon="action.icon"
                :disabled="Boolean(extraActionReason(action))"
                :title="extraActionReason(action)"
                class="w-full justify-start"
                @click="() => runExtraAction(action)"
            >
                {{ action.label || '' }}
            </UButton>
        </template>

        <!-- Thread family navigation -->
        <template v-if="$slots['family-actions']">
            <div class="my-1 border-t border-[color:var(--md-border-color)]/30" />
            <slot name="family-actions" :action-props="familyActionProps" />
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, shallowRef, watch, onScopeDispose } from 'vue';
import { liveQuery, type Subscription } from 'dexie';
import type { UnifiedSidebarItem } from '~/types/sidebar';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { usePinnedItems } from '~/composables/sidebar/usePinnedItems';
import { isMobile } from '~/state/global';
import {
    useThreadHistoryActions,
    type ThreadHistoryAction,
} from '~/composables/threads/useThreadHistoryActions';
import {
    useDocumentHistoryActions,
    type DocumentHistoryAction,
} from '~/composables/documents/useDocumentHistoryActions';

type ExtraAction = ThreadHistoryAction | DocumentHistoryAction;

const props = defineProps<{
    item: UnifiedSidebarItem;
    canOpenInNewTab: boolean;
    canOpenInNewPane: boolean;
}>();
const actionsOpen = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{
    'open-tab': [];
    'open-pane': [];
    rename: [item: UnifiedSidebarItem];
    delete: [item: UnifiedSidebarItem];
    'add-to-project': [item: UnifiedSidebarItem];
}>();

const iconMore = useIcon('ui.more');
const iconEdit = useIcon('ui.edit');
const iconTrash = useIcon('ui.trash');
const iconFolder = useIcon('sidebar.new_folder');
const iconOpenTab = useIcon('ui.open_tab');
const iconOpenPane = useIcon('ui.open_pane');
const iconPin = useIcon('ui.pin');

const threadActions = useThreadHistoryActions();
const documentActions = useDocumentHistoryActions();

function buttonOverrides(action: string) {
    return useThemeOverrides({
        component: 'button',
        context: 'sidebar',
        identifier: `sidebar.unified-item.${action}`,
        isNuxtUI: true,
    });
}

const actionButtons = {
    rename: { icon: iconEdit, overrides: buttonOverrides('rename') },
    delete: { icon: iconTrash, overrides: buttonOverrides('delete') },
    'add-to-project': { icon: iconFolder, overrides: buttonOverrides('add-to-project') },
    'open-tab': { icon: iconOpenTab, overrides: buttonOverrides('open-tab') },
    'open-pane': { icon: iconOpenPane, overrides: buttonOverrides('open-pane') },
    pin: { icon: iconPin, overrides: buttonOverrides('pin') },
    extra: { icon: iconMore, overrides: buttonOverrides('extra') },
};

// Theme overrides function for action buttons
const actionButtonProps = (id: keyof typeof actionButtons) => {
    const { icon, overrides } = actionButtons[id];
    return {
        color: 'neutral' as const,
        variant: 'popover' as const,
        size: 'sm' as const,
        icon: icon.value,
        ...overrides.value,
    };
};

const familyActionProps = (icon: string) => ({ ...actionButtonProps('extra'), icon });

const pins = usePinnedItems();
const pinned = computed(() => pins.isPinned(props.item.type, props.item.id));
async function togglePin() {
    actionsOpen.value = false;
    try {
        await pins.toggle(props.item.type, props.item.id);
    } catch (e: unknown) {
        console.error('[SidebarUnifiedItem] Pin error', e);
    }
}

const extraActions = computed<readonly ExtraAction[]>(() =>
    props.item.type === 'thread' ? threadActions.value : documentActions.value
);

const inspectedReasons = shallowRef<Record<string, string | undefined>>({});
let availabilitySubscription: Subscription | undefined;
let availabilityRevision = 0;
function closeAvailability() { availabilityRevision++; availabilitySubscription?.unsubscribe(); availabilitySubscription = undefined; inspectedReasons.value = {}; }
const stopAvailability = watch([actionsOpen, () => props.item.id, extraActions], () => {
    closeAvailability();
    if (!actionsOpen.value || props.item.type !== 'thread') return;
    const checks = threadActions.value.filter(action => action.inspectDisabledReason);
    if (!checks.length) return;
    const db = getDb(); const generation = getWorkspaceGeneration(); const id = props.item.id; const revision = availabilityRevision;
    inspectedReasons.value = Object.fromEntries(checks.map(action => [action.id, 'Checking conversation eligibility…']));
    availabilitySubscription = liveQuery(async () => {
        const document = await db.threads.get(id);
        return Object.fromEntries(await Promise.all(checks.map(async action =>
            [action.id, document ? await action.inspectDisabledReason!({ document }) : 'Conversation is unavailable.'] as const)));
    }).subscribe({ next: reasons => {
        if (revision === availabilityRevision && db === getDb() && generation === getWorkspaceGeneration()) inspectedReasons.value = reasons;
    }, error: () => {
        if (revision === availabilityRevision) inspectedReasons.value = Object.fromEntries(checks.map(action => [action.id, 'Unable to check conversation eligibility. Close and reopen this menu.']));
    } });
}, { immediate: true });
const stopWorkspaceAvailability = subscribeActiveWorkspaceDb(() => { actionsOpen.value = false; closeAvailability(); });
onScopeDispose(() => { stopAvailability(); stopWorkspaceAvailability(); closeAvailability(); });
function extraActionReason(action: ExtraAction): string | undefined {
    if (props.item.type !== 'thread') return undefined;
    const threadAction = action as ThreadHistoryAction;
    return threadAction.disabledReason?.({ threadId: props.item.id }) || inspectedReasons.value[action.id];
}

async function runExtraAction(action: ExtraAction) {
    if (extraActionReason(action)) return;
    try {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        if (props.item.type === 'thread') {
            const thread = await db.threads.get(props.item.id);
            if (!thread || db !== getDb() || generation !== getWorkspaceGeneration()) return;
            if (await (action as ThreadHistoryAction).inspectDisabledReason?.({ document: thread })) return;
            if (db !== getDb() || generation !== getWorkspaceGeneration()) return;
            await (action as ThreadHistoryAction).handler({ document: thread });
        } else {
            const doc = await db.posts.get(props.item.id);
            if (!doc || db !== getDb() || generation !== getWorkspaceGeneration()) return;
            await (action as DocumentHistoryAction).handler({ document: doc });
        }
    } catch (e: unknown) {
        console.error('[SidebarUnifiedItem] Plugin action error', action.id, e);
    }
}
</script>
