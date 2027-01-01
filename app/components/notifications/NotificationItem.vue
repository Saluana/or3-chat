<template>
    <div
        class="notification-item relative flex cursor-pointer gap-3 px-3 py-3 transition-colors"
        :class="{ 'notification-item--unread': isUnread }"
        role="button"
        tabindex="0"
        @click="handleClick"
        @keydown.enter.self.prevent="handleClick"
        @keydown.space.self.prevent="handleClick"
    >
        <!-- Chat initial, or the notification type icon -->
        <div
            class="notification-type-icon flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-[var(--md-surface-container-high)]"
            :class="{
                'notification-type-icon--unread': avatarLetter && isUnread,
                'text-[var(--md-error)]': isFailure,
            }"
        >
            <span v-if="avatarLetter" class="text-xs font-semibold" aria-hidden="true">{{ avatarLetter }}</span>
            <UIcon v-else :name="typeIcon" class="h-[18px] w-[18px]" />
        </div>

        <!-- Content -->
        <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
                <div
                    class="notification-title min-w-0 flex-1 truncate text-sm text-[var(--md-on-surface)]"
                    :class="isUnread ? 'font-semibold' : 'font-medium'"
                >
                    {{ displayTitle }}
                </div>
                <span
                    v-if="replyCount > 0"
                    class="notification-reply-count shrink-0 rounded-full px-1.5 text-[11px] leading-[18px]"
                    :class="{ 'notification-reply-count--unread': isUnread }"
                >
                    {{ replyCount === 1 ? '1 reply' : `${replyCount} replies` }}
                </span>
                <span
                    v-else-if="isUnread"
                    class="notification-unread-indicator h-2 w-2 shrink-0 rounded-full bg-[var(--md-primary)]"
                ><span class="sr-only">Unread</span></span>
            </div>

            <div
                v-if="isFailure"
                class="notification-status mt-0.5 text-xs font-medium text-[var(--md-error)]"
            >
                {{ notification.title }}
            </div>

            <div
                v-if="displayBody"
                class="notification-body mt-0.5 line-clamp-2 wrap-anywhere text-xs leading-relaxed text-[var(--md-on-surface-variant)]"
            >
                {{ displayBody }}
            </div>

            <div class="notification-timestamp mt-1 text-[11px] text-[var(--md-on-surface-variant)]">
                {{ formattedTime }}
            </div>

            <!-- Actions other than opening the chat, which the row itself does -->
            <div
                v-if="visibleActions.length > 0"
                class="notification-actions mt-1.5 flex flex-wrap gap-x-3"
            >
                <UButton
                    v-for="action in visibleActions"
                    :key="action.id"
                    class="theme-btn notification-action-btn h-auto! min-w-0! px-0! py-0.5!"
                    variant="link"
                    color="primary"
                    size="xs"
                    @click.stop="handleActionClick(action)"
                >
                    {{ action.label }}
                </UButton>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, inject, onBeforeUnmount, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useIcon } from '~/composables/useIcon';
import { useHooks } from '~/core/hooks/useHooks';
import type { Notification, NotificationAction } from '~/db/schema';
import { NOTIFICATION_POPOVER_CLOSE_KEY } from './notification-popover';
import { getActiveWorkspaceId, getWorkspaceGeneration } from '~/db/client';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import { getWorkspaceResourceNavigationApi } from '~/utils/workspaceResourceNavigation';

const props = withDefaults(
    defineProps<{
        /** Newest notification of the row; a chat's notifications share one row. */
        notification: Notification;
        onMarkRead: (id: string) => Promise<void>;
        /** Current title of the notification's chat, when it has one. */
        chatTitle?: string;
        /** Text of the reply this notification announces. */
        preview?: string;
        /** Replies announced for this chat. */
        replyCount?: number;
        /** Whether any notification in the row is unread. */
        unread?: boolean;
    }>(),
    { chatTitle: undefined, preview: undefined, replyCount: 0, unread: undefined }
);

const isUnread = computed(() => props.unread ?? !props.notification.read_at);
const isFailure = computed(
    () => Boolean(props.chatTitle) && props.notification.type === 'system.warning'
);
const displayTitle = computed(() => props.chatTitle || props.notification.title);
const displayBody = computed(() => props.preview || props.notification.body);
const avatarLetter = computed(() =>
    props.chatTitle && props.notification.type === 'ai.message.received'
        ? Array.from(props.chatTitle.trim())[0]?.toUpperCase()
        : undefined
);
const visibleActions = computed(() =>
    (props.notification.actions ?? []).filter((action) => {
        const target = action.target as { threadId?: string; thread_id?: string } | undefined;
        return !(action.kind === 'navigate' && (target?.threadId || target?.thread_id));
    })
);

const router = useRouter();
const hooks = useHooks();
const hasMarkedRead = ref(false);
// A newer notification can take over this chat's row.
watch(() => props.notification.id, () => {
    hasMarkedRead.value = false;
});
const closePopover = inject<(() => void) | null>(
    NOTIFICATION_POPOVER_CLOSE_KEY,
    null
);

// Pre-compute all possible icons at setup time to avoid calling useIcon inside computed
// This follows Vue best practices - composables should only be called at setup, not in getters
const icons = {
    'ai.message.received': useIcon('notification.message'),
    'workflow.completed': useIcon('notification.workflow'),
    'sync.conflict': useIcon('notification.sync'),
    'system.warning': useIcon('notification.warning'),
    default: useIcon('notification.default'),
} as const;

// Type-safe lookup using pre-computed icons
// We access .value to unwrap the ComputedRef and return a plain string
const typeIcon = computed(() => {
    const notificationType = props.notification.type;
    if (notificationType in icons) {
        return icons[notificationType as keyof typeof icons].value;
    }
    return icons.default.value;
});

// Format timestamp as relative time
// Note: timestamps are in seconds (nowSec()), so we multiply by 1000 for comparison with Date.now()
const formattedTime = computed(() => {
    const now = Date.now();
    // created_at is in seconds, convert to milliseconds
    const created = props.notification.created_at * 1000;
    const diff = now - created;

    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) return `${days}d ago`;
    if (hours > 0) return `${hours}h ago`;
    if (minutes > 0) return `${minutes}m ago`;
    return 'Just now';
});

const markReadOnce = async (): Promise<void> => {
    if (!isUnread.value || hasMarkedRead.value) return;
    const id = props.notification.id;
    await props.onMarkRead(id);
    if (props.notification.id === id) hasMarkedRead.value = true;
};

function actionIsCurrent(action: NotificationAction): boolean {
    const workspaceId = action.data?.workspaceId;
    return typeof workspaceId !== 'string' || workspaceId === (getActiveWorkspaceId() ?? 'local');
}

function handleClick() {
    return handleActionClick(props.notification.actions?.find(a => a.kind === 'navigate'));
}

// A slow mark-read transaction leaves the row interactive. Keep the activation
// tied to the notification the user selected, even if its group updates.
let activating: string | undefined;
onBeforeUnmount(() => { activating = undefined; });
async function handleActionClick(action?: NotificationAction) {
    const { id, user_id } = props.notification;
    if (activating === id || (action && !actionIsCurrent(action))) return;
    const generation = getWorkspaceGeneration();
    activating = id;
    try {
        await markReadOnce();
        if (activating !== id || generation !== getWorkspaceGeneration() || props.notification.id !== id ||
            props.notification.user_id !== user_id || (action && !actionIsCurrent(action))) return;
        closePopover?.();
        if (action) await executeAction(action);
    } finally {
        if (activating === id) activating = undefined;
    }
}

async function executeAction(action: NotificationAction) {
    if (action.kind === 'navigate') {
        const target = (action.target ?? {}) as {
            route?: string;
            threadId?: string;
            documentId?: string;
            thread_id?: string;
            document_id?: string;
        };
        const threadId = target.threadId ?? target.thread_id;
        const documentId = target.documentId ?? target.document_id;
        // Directly rebinding the pane would carry the current tab's draft
        // into the notification target. Let the workspace own the switch.
        const navigation = getWorkspaceResourceNavigationApi();
        if (navigation?.canOpenInNewTab() && (threadId || documentId)) {
            await navigation.openResource(
                threadId ? { kind: 'chat', threadId } : { kind: 'document', documentId: documentId! },
                'new-tab',
                { reuseExisting: true }
            );
            return;
        }
        const multiPane = getGlobalMultiPaneApi();
        if (threadId && multiPane) {
            const idx = multiPane.activePaneIndex.value ?? 0;
            multiPane.updatePane(idx, {
                mode: 'chat',
                documentId: undefined,
            });
            await multiPane.setPaneThread(idx, threadId);
            return;
        }
        if (documentId && multiPane) {
            const idx = multiPane.activePaneIndex.value ?? 0;
            multiPane.updatePane(idx, {
                mode: 'doc',
                threadId: '',
            });
            await multiPane.setPaneApp(idx, 'doc', { recordId: documentId });
            return;
        }
        // Handle navigation
        if (target.route) {
            await router.push(target.route);
        } else if (threadId) {
            await router.push(`/chat/${threadId}`);
        } else if (documentId) {
            await router.push(`/docs/${documentId}`);
        }
    } else if (action.kind === 'callback') {
        // Emit hook for callback actions
        await hooks.doAction('notify:action:clicked', {
            notification: props.notification,
            action,
        });
    }
}
</script>

<style scoped>
.notification-item + .notification-item {
    border-top: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-border-color);
}
.notification-item--unread {
    background-color: color-mix(in srgb, var(--md-primary) 6%, transparent);
}
.notification-item:hover {
    background-color: var(--md-surface-hover);
}
.notification-item:focus-visible {
    outline: 2px solid var(--md-primary);
    outline-offset: -2px;
}
.notification-type-icon--unread {
    color: var(--md-primary);
    background-color: color-mix(in srgb, var(--md-primary) 15%, transparent);
}
.notification-reply-count {
    color: var(--md-on-surface-variant);
}
.notification-reply-count--unread {
    color: var(--md-primary);
    background-color: color-mix(in srgb, var(--md-primary) 15%, transparent);
}
</style>
