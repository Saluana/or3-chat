import { computed, effectScope } from 'vue';
import { useNuxtApp } from '#app';
import { useIcon } from '~/composables/useIcon';
import { useThemeOverrides } from '~/composables/useThemeResolver';

function createSharedChatMessageTheme() {
    const warningIcon = useIcon('ui.warning');
    const copyIcon = useIcon('chat.message.copy');
    const copiedIcon = useIcon('ui.check');
    const retryIcon = useIcon('chat.message.retry');
    const usageIcon = useIcon('chat.message.usage');
    const continueIcon = useIcon('chat.message.continue');
    const branchIcon = useIcon('chat.message.branch');
    const editIcon = useIcon('chat.message.edit');
    const saveMemoryIcon = useIcon('sidebar.project.memory');
    const previousIcon = useIcon('ui.chevron.left');
    const nextIcon = useIcon('ui.chevron.right');

    const copyButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.copy',
        isNuxtUI: true,
    });
    const retryButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.retry',
        isNuxtUI: true,
    });
    const continueButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.continue',
        isNuxtUI: true,
    });
    const branchButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.branch',
        isNuxtUI: true,
    });
    const editButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.edit',
        isNuxtUI: true,
    });
    const pluginActionButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.plugin-action',
        isNuxtUI: true,
    });
    const saveEditButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.save-edit',
        isNuxtUI: true,
    });
    const cancelEditButtonOverrides = useThemeOverrides({
        component: 'button',
        context: 'message',
        identifier: 'message.cancel-edit',
        isNuxtUI: true,
    });
    const userContainerOverrides = useThemeOverrides({
        component: 'div',
        context: 'message',
        identifier: 'message.user-container',
        isNuxtUI: false,
    });
    const assistantContainerOverrides = useThemeOverrides({
        component: 'div',
        context: 'message',
        identifier: 'message.assistant-container',
        isNuxtUI: false,
    });

    const baseCopyButtonProps = computed(() => ({
        icon: copyIcon.value,
        color: 'info' as const,
        size: 'sm' as const,
        class: 'text-black dark:text-white/95 flex items-center justify-center',
        ...copyButtonOverrides.value,
    }));
    const copiedButtonProps = computed(() => ({
        ...baseCopyButtonProps.value,
        icon: copiedIcon.value,
    }));
    const retryButtonProps = computed(() => ({
        icon: retryIcon.value,
        color: 'info' as const,
        size: 'sm' as const,
        class: 'text-black dark:text-white/95 flex items-center justify-center',
        ...retryButtonOverrides.value,
    }));
    const continueButtonProps = computed(() => ({
        icon: continueIcon.value || 'heroicons:play-20-solid',
        color: 'success' as const,
        size: 'sm' as const,
        class: 'text-black dark:text-white/95 flex items-center justify-center',
        ...continueButtonOverrides.value,
    }));
    const branchButtonProps = computed(() => ({
        icon: branchIcon.value,
        color: 'info' as const,
        size: 'sm' as const,
        class: 'text-black dark:text-white/95 flex items-center justify-center',
        ...branchButtonOverrides.value,
    }));
    const editButtonProps = computed(() => ({
        icon: editIcon.value,
        color: 'info' as const,
        size: 'sm' as const,
        class: 'text-black dark:text-white/95 flex items-center justify-center',
        ...editButtonOverrides.value,
    }));
    const pluginActionButtonProps = computed(() => ({
        color: 'info' as const,
        size: 'sm' as const,
        class: 'text-black dark:text-white/95 flex items-center justify-center',
        ...pluginActionButtonOverrides.value,
    }));
    const saveEditButtonProps = computed(() => ({
        size: 'sm' as const,
        color: 'success' as const,
        class: 'theme-btn',
        ...saveEditButtonOverrides.value,
    }));
    const cancelEditButtonProps = computed(() => ({
        size: 'sm' as const,
        color: 'error' as const,
        class: 'theme-btn',
        ...cancelEditButtonOverrides.value,
    }));

    return {
        warningIcon,
        usageIcon,
        saveMemoryIcon,
        previousIcon,
        nextIcon,
        baseCopyButtonProps,
        copiedButtonProps,
        retryButtonProps,
        continueButtonProps,
        branchButtonProps,
        editButtonProps,
        pluginActionButtonProps,
        saveEditButtonProps,
        cancelEditButtonProps,
        userContainerOverrides,
        assistantContainerOverrides,
    };
}

type SharedChatMessageTheme = ReturnType<typeof createSharedChatMessageTheme>;

const cache = new WeakMap<object, SharedChatMessageTheme>();

/**
 * Shares resolved message icon and theme override computeds across all
 * `ChatMessage` instances within the same Nuxt app (SSR-isolated, zero
 * per-message resolver churn on thread switch, scroll, or theme switch).
 */
export function useChatMessageSharedTheme(): SharedChatMessageTheme {
    const nuxtApp = useNuxtApp();
    const existing = cache.get(nuxtApp);
    if (existing) return existing;
    const scope = effectScope(true);
    const created = scope.run(() => createSharedChatMessageTheme())!;
    cache.set(nuxtApp, created);
    if (import.meta.client) {
        nuxtApp.vueApp.onUnmount(() => {
            scope.stop();
            cache.delete(nuxtApp);
        });
    }
    return created;
}
