<template>
    <UPopover v-model:open="open" :content="popoverContent" :ui="popoverUi">
        <UTooltip
            id="tooltip-notifications"
            :delay-duration="0"
            :content="tooltipContent"
            :text="tooltipText"
        >
            <UButton
                v-bind="mergedButtonProps"
                type="button"
                aria-label="Notifications"
                :class="['notification-bell-btn', baseButtonClass, buttonClass]"
            >
                <template #default>
                    <span class="flex w-full items-center justify-center">
                        <span class="relative inline-flex">
                            <UIcon
                                :name="iconBell"
                                :class="compact ? 'h-5 w-5' : 'h-[24px] w-[24px]'"
                            />
                            <Transition name="or3-reveal">
                            <span
                                v-if="unreadCount > 0"
                                :key="Math.min(unreadCount, 10)"
                                class="notification-badge absolute -top-1 -right-1.5 flex h-[15px] min-w-[15px] items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none"
                                :aria-label="`${unreadCount} unread notifications`"
                            >
                                {{ unreadCount > 9 ? '9+' : unreadCount }}
                            </span>
                            </Transition>
                        </span>
                    </span>
                </template>
            </UButton>
        </UTooltip>
        <template #content>
            <NotificationsNotificationPanel />
        </template>
    </UPopover>
</template>

<script setup lang="ts">
import { computed, ref, watch, provide } from 'vue';
import { useRoute } from 'vue-router';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useNotifications } from '~/composables/notifications/useNotifications';
import { NOTIFICATION_POPOVER_CLOSE_KEY } from './notification-popover';

const props = withDefaults(
    defineProps<{
        popoverSide?: 'left' | 'right' | 'top' | 'bottom';
        popoverAlign?: 'start' | 'center' | 'end';
        tooltipSide?: 'left' | 'right' | 'top' | 'bottom';
        buttonProps?: Record<string, unknown>;
        buttonClass?: string;
        compact?: boolean;
    }>(),
    {
        popoverSide: 'right',
        popoverAlign: 'end',
        tooltipSide: 'right',
        buttonProps: undefined,
        buttonClass: undefined,
        compact: false,
    }
);

const iconBell = useIcon('notification.bell');
const { unreadCount } = useNotifications();
const open = ref(false);
const route = useRoute();
const closePopover = () => {
    open.value = false;
};

watch(
    () => route.fullPath,
    () => {
        closePopover();
    }
);

provide(NOTIFICATION_POPOVER_CLOSE_KEY, closePopover);

const popoverUi = {
    content: 'data-[state=open]:animate-[fade-in_100ms_var(--ease-out)] data-[state=closed]:animate-[fade-out_100ms_var(--ease-out)]',
};

const popoverContent = computed(() => ({
    side: props.popoverSide,
    align: props.popoverAlign,
}));

const tooltipContent = computed(() => ({
    side: props.tooltipSide,
}));

const tooltipText = computed(() => {
    if (unreadCount.value === 0) return 'Notifications';
    return `Notifications (${unreadCount.value > 99 ? '99+' : unreadCount.value} unread)`;
});

const buttonProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'sidebar',
        identifier: 'sidebar.bottom-nav.notifications',
        isNuxtUI: true,
    });
    return {
        variant: 'soft' as const,
        color: 'neutral' as const,
        block: true,
        ...overrides.value,
    };
});

const mergedButtonProps = computed(() => ({
    ...(props.buttonProps ? {} : buttonProps.value),
    ...(props.buttonProps ?? {}),
}));

const baseButtonClass = computed(() =>
    props.buttonProps ? 'relative' : 'relative w-[48px] h-[48px] !p-0'
);
</script>

<style scoped>
/* Accent, not error: unread replies are good news. The ring separates the
   badge from the bell on any button background. */
.notification-badge {
    color: var(--md-on-primary);
    background: var(--md-primary);
    box-shadow: 0 0 0 2px var(--md-surface);
}
</style>
