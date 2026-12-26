import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref, computed, defineComponent, h } from 'vue';
import NotificationBell from '../NotificationBell.vue';

const unreadCountRef = ref(0);

vi.mock('~/composables/notifications/useNotifications', () => ({
    useNotifications: () => ({
        unreadCount: computed(() => unreadCountRef.value),
    }),
}));

vi.mock('~/composables/useIcon', () => ({
    useIcon: () => computed(() => 'icon-bell'),
}));

vi.mock('vue-router', () => ({
    useRoute: () => ({ fullPath: '/' }),
}));

const UPopoverStub = defineComponent({
    props: { open: Boolean },
    setup(_props, { slots }) {
        return () =>
            h('div', [slots.default?.(), slots.content ? slots.content() : null]);
    },
});

const UTooltipStub = defineComponent({
    props: { text: { type: String, default: '' } },
    setup(props, { slots }) {
        return () => h('div', { 'data-tooltip': props.text }, slots.default?.());
    },
});

const UButtonStub = {
    template: '<button type="button"><slot /></button>',
};

const UIconStub = {
    template: '<span class="icon" />',
};

describe('NotificationBell', () => {
    beforeEach(() => {
        unreadCountRef.value = 0;
    });

    it('keeps the panel mounted during the popover leave transition and preserves the themed trigger', async () => {
        const wrapper = mount(NotificationBell, {
            props: { openOnMount: true, buttonClass: 'workspace-chrome-action', buttonProps: { square: true }, compact: true },
            global: { stubs: {
                UPopover: UPopoverStub, UTooltip: UTooltipStub, UButton: UButtonStub, UIcon: UIconStub,
                LazyNotificationsNotificationPanel: { template: '<section />' },
            } },
        });
        expect(wrapper.get('button[aria-label="Notifications"]').classes()).toContain('workspace-chrome-action');
        const popover = wrapper.getComponent(UPopoverStub);
        expect(popover.props('open')).toBe(true);
        const panel = popover.get('section').element;
        popover.vm.$emit('update:open', false);
        await wrapper.vm.$nextTick();
        expect(popover.props('open')).toBe(false);
        expect(popover.get('section').element).toBe(panel);
    });

    it('shows tooltip with no unread count', () => {
        const wrapper = mount(NotificationBell, {
            global: {
                stubs: {
                    UPopover: UPopoverStub,
                    UTooltip: UTooltipStub,
                    UButton: UButtonStub,
                    UIcon: UIconStub,
                    LazyNotificationsNotificationPanel: true,
                },
            },
        });

        const tooltip = wrapper.find('[data-tooltip]');
        expect(tooltip.attributes('data-tooltip')).toBe('Notifications');
        expect(wrapper.find('[aria-label="0 unread notifications"]').exists()).toBe(false);
    });

    it('caps badge at 9+ and keeps the full cap in the tooltip', () => {
        unreadCountRef.value = 120;
        const wrapper = mount(NotificationBell, {
            global: {
                stubs: {
                    UPopover: UPopoverStub,
                    UTooltip: UTooltipStub,
                    UButton: UButtonStub,
                    UIcon: UIconStub,
                    LazyNotificationsNotificationPanel: true,
                },
            },
        });

        const tooltip = wrapper.find('[data-tooltip]');
        expect(tooltip.attributes('data-tooltip')).toBe('Notifications (99+ unread)');
        expect(wrapper.find('.notification-badge').text()).toBe('9+');
    });

    it('uses the compact icon size when placed in workspace chrome', () => {
        const wrapper = mount(NotificationBell, {
            props: { compact: true },
            global: {
                stubs: {
                    UPopover: UPopoverStub,
                    UTooltip: UTooltipStub,
                    UButton: UButtonStub,
                    UIcon: UIconStub,
                    LazyNotificationsNotificationPanel: true,
                },
            },
        });

        expect(wrapper.find('.icon').classes()).toContain('h-5');
        expect(wrapper.find('.icon').classes()).toContain('w-5');
    });
});
