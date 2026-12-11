<template>
    <div class="notification-panel flex w-80 max-w-[calc(100vw-2rem)] flex-col">
        <!-- Header -->
        <div class="notification-panel-header flex items-center justify-between gap-2 px-3 py-2.5">
            <div class="flex min-w-0 items-center gap-2">
                <span class="text-sm font-semibold text-[var(--md-on-surface)]">Notifications</span>
                <span
                    v-if="unreadCount > 0"
                    class="notification-panel-count rounded-full px-1.5 text-[11px] font-semibold leading-[18px]"
                >
                    {{ unreadCount > 99 ? '99+' : unreadCount }} new
                </span>
            </div>
            <UButton
                v-if="unreadCount > 0"
                v-bind="markAllReadButtonProps"
                @click="handleMarkAllRead"
            >
                Mark all read
            </UButton>
        </div>

        <!-- Notifications list -->
        <div class="or3-view-stack max-h-[min(22rem,60vh)] overflow-y-auto overscroll-contain">
            <Transition name="or3-reveal" @before-leave="makeLeavingInert">
            <div v-if="loading" class="p-4 text-center or3-loading-delay">
                <span class="text-xs text-[var(--md-on-surface-variant)] animate-pulse">
                    Loading…
                </span>
            </div>

            <div v-else-if="notifications.length === 0" class="flex min-h-[140px] flex-col items-center justify-center gap-1 p-8 text-center">
                <UIcon
                    :name="iconBell"
                    class="mb-1 h-8 w-8 text-[var(--md-on-surface-variant)] opacity-40"
                />
                <span class="text-sm font-medium text-[var(--md-on-surface)]">You're all caught up</span>
                <span class="text-xs text-[var(--md-on-surface-variant)]">
                    No notifications
                </span>
            </div>

            <TransitionGroup v-else tag="div" name="or3-reveal" class="relative" @before-leave="holdLeavingPosition">
                <NotificationsNotificationItem
                    v-for="group in groups"
                    :key="group.key"
                    :notification="group.latest"
                    :unread="group.unread"
                    :reply-count="group.replyCount"
                    :chat-title="group.latest.thread_id ? chatTitles.get(group.latest.thread_id) : undefined"
                    :preview="previewFor(group.latest)"
                    :on-mark-read="() => markGroupRead(group)"
                />
            </TransitionGroup>
            </Transition>
        </div>

        <!-- Footer: clear all, confirmed in place -->
        <div
            v-if="notifications.length > 0 || openActivity"
            class="notification-panel-footer flex min-h-11 items-center gap-2 px-3 py-1.5"
            :class="showClearConfirm ? 'justify-between' : 'justify-end'"
        >
            <template v-if="!showClearConfirm">
                <UButton v-if="openActivity" class="mr-auto" size="xs" variant="ghost" color="neutral"
                    @click="closePopover?.(); openActivity()">Activity Center</UButton>
                <UButton
                    v-if="notifications.length"
                    v-bind="clearAllButtonProps"
                    @click="showClearConfirm = true"
                >
                    Clear all
                </UButton>
            </template>
            <template v-else>
                <span role="alert" class="min-w-0 text-xs font-medium text-[var(--md-on-surface)]">
                    Clear all notifications?
                </span>
                <div class="flex shrink-0 gap-1.5">
                    <UButton v-bind="clearCancelButtonProps" @click="showClearConfirm = false">
                        Cancel
                    </UButton>
                    <UButton v-bind="clearConfirmButtonProps" @click="confirmClearAll">
                        Clear
                    </UButton>
                </div>
            </template>
        </div>
    </div>
</template>

<script setup lang="ts">
import { holdLeavingPosition, makeLeavingInert } from '~/utils/motion';
import { NOTIFICATION_POPOVER_CLOSE_KEY } from './notification-popover';
import { computed, inject, ref, watch, type ComputedRef } from 'vue';
import { getDb } from '~/db/client';
import type { Notification } from '~/db/schema';
import { useIcon } from '~/composables/useIcon';
import { useNotifications } from '~/composables/notifications/useNotifications';
import { useThemeOverrides } from '~/composables/useThemeResolver';

const closePopover = inject<() => void>(NOTIFICATION_POPOVER_CLOSE_KEY);
const openActivity = inject<ComputedRef<(() => Promise<void>) | undefined> | null>('or3:open-activity', null);

const iconBell = useIcon('notification.bell');
const iconTrash = useIcon('ui.trash');
const iconCheck = useIcon('ui.check');

const { notifications, unreadCount, loading, markRead, markThreadRead, markAllRead, clearAll } =
    useNotifications();

interface NotificationGroup {
    key: string;
    /** Newest notification; the list arrives newest first. */
    latest: Notification;
    unread: boolean;
    replyCount: number;
}

// One row per chat; notifications without a chat stay separate.
const groups = computed(() => {
    const byKey = new Map<string, NotificationGroup>();
    for (const n of notifications.value) {
        const key = n.thread_id ? `thread:${n.thread_id}` : n.id;
        let group = byKey.get(key);
        if (!group) {
            group = { key, latest: n, unread: false, replyCount: 0 };
            byKey.set(key, group);
        }
        if (!n.read_at) group.unread = true;
        if (n.type === 'ai.message.received') group.replyCount++;
    }
    return [...byKey.values()];
});

function replyMessageId(n: Notification): string | undefined {
    if (n.type !== 'ai.message.received') return undefined;
    const id = n.actions?.find((a) => a.kind === 'navigate')?.data?.messageId;
    return typeof id === 'string' ? id : undefined;
}

function messagePreview(data: unknown): string {
    const content = (data as { content?: unknown } | null)?.content;
    const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
            ? content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join(' ')
            : '';
    return text.replace(/^#{1,6}\s.*$/gm, '').replace(/[#*_`>|~]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

// Chat names and reply text are read when shown, so renames and deletions stay current.
const chatTitles = ref(new Map<string, string>());
const previews = ref(new Map<string, string>());
let lookupToken = 0;

watch(groups, async (list) => {
    const token = ++lookupToken;
    const threadIds = [...new Set(list.flatMap((g) => g.latest.thread_id ?? []))];
    const messageIds = list.flatMap((g) => replyMessageId(g.latest) ?? []);
    if (!threadIds.length && !messageIds.length) return;
    try {
        const db = getDb();
        const [threads, messages] = await Promise.all([
            db.threads.bulkGet(threadIds),
            db.messages.bulkGet(messageIds),
        ]);
        if (token !== lookupToken) return;
        chatTitles.value = new Map(threadIds.map((id, i) => {
            const thread = threads[i];
            if (!thread || thread.deleted) return [id, 'Deleted chat'];
            return [id, thread.title?.trim() || 'Untitled chat'];
        }));
        previews.value = new Map(messageIds.flatMap((id, i) => {
            const message = messages[i];
            const text = message && !message.deleted ? messagePreview(message.data) : '';
            return text ? [[id, text] as [string, string]] : [];
        }));
    } catch (err) {
        console.error('[NotificationPanel] Failed to load chat details:', err);
    }
}, { immediate: true });

function previewFor(n: Notification): string | undefined {
    const id = replyMessageId(n);
    return id ? previews.value.get(id) : undefined;
}

async function markGroupRead(group: NotificationGroup): Promise<void> {
    if (group.latest.thread_id) await markThreadRead(group.latest.thread_id);
    else await markRead(group.latest.id);
}

const showClearConfirm = ref(false);

const markAllReadOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'notifications.mark-all-read',
    isNuxtUI: true,
});

const clearAllOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'notifications.clear-all',
    isNuxtUI: true,
});

const clearCancelOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'notifications.clear.cancel',
    isNuxtUI: true,
});

const clearConfirmOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'notifications.clear.confirm',
    isNuxtUI: true,
});

const markAllReadButtonProps = computed(() => ({
    variant: 'ghost' as const,
    color: 'primary' as const,
    size: 'xs' as const,
    icon: iconCheck.value,
    class: 'w-fit shrink-0',
    ...markAllReadOverrides.value,
}));

const clearAllButtonProps = computed(() => ({
    variant: 'ghost' as const,
    color: 'neutral' as const,
    size: 'xs' as const,
    icon: iconTrash.value,
    class: 'notification-clear-all w-fit',
    ...clearAllOverrides.value,
}));

const clearCancelButtonProps = computed(() => ({
    variant: 'ghost' as const,
    color: 'neutral' as const,
    size: 'xs' as const,
    class: 'w-fit',
    ...clearCancelOverrides.value,
}));

const clearConfirmButtonProps = computed(() => ({
    variant: 'solid' as const,
    color: 'error' as const,
    size: 'xs' as const,
    class: 'w-fit',
    ...clearConfirmOverrides.value,
}));

async function handleMarkAllRead() {
    await markAllRead();
}

async function confirmClearAll() {
    await clearAll();
    showClearConfirm.value = false;
}
</script>

<style scoped>
.notification-panel-header {
    border-bottom: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-border-color);
}
.notification-panel-footer {
    border-top: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-border-color);
}
.notification-panel-count {
    color: var(--md-on-primary);
    background: var(--md-primary);
}
.notification-panel :deep(.notification-clear-all:hover) {
    color: var(--md-error);
}
</style>
