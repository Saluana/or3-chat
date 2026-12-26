import { computed, effectScope, type ComputedRef, type InjectionKey } from 'vue';
import type { RuntimeOptions } from '@nuxt/icon/module';
import { useNuxtApp } from '#app';
import { useAppConfig, type useToast } from '#imports';
import { useMessageActions } from '~/composables/chat/useMessageActions';
import { useIcon } from '~/composables/useIcon';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { mergeOverrideClasses } from '~/theme/_shared/merge-override-classes';

export const chatMessageViewKey: InjectionKey<{
    actionIconClasses: ComputedRef<ReadonlyMap<string, string>>;
    toast: ReturnType<typeof useToast>;
}> = Symbol('chat-message-view');

const ACTION_BUTTON_BASE = 'inline-flex items-center justify-center aspect-square h-8 p-0 rounded-[var(--md-border-radius-small)] cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-75 aria-disabled:cursor-not-allowed aria-disabled:opacity-75 focus-visible:outline-3 focus-visible:outline-(--cm-action-color)/25';
const ACTION_VARIANTS: Record<string, string> = {
    solid: 'text-inverted bg-(--cm-action-color) hover:bg-(--cm-action-color)/75 active:bg-(--cm-action-color)/75 disabled:bg-(--cm-action-color) aria-disabled:bg-(--cm-action-color)',
    outline: 'text-(--cm-action-color) ring ring-inset ring-(--cm-action-color)/50 hover:bg-(--cm-action-color)/10 active:bg-(--cm-action-color)/10',
    soft: 'text-(--cm-action-color) bg-(--cm-action-color)/10 hover:bg-(--cm-action-color)/15 active:bg-(--cm-action-color)/15',
    subtle: 'text-(--cm-action-color) bg-(--cm-action-color)/10 ring ring-inset ring-(--cm-action-color)/25 hover:bg-(--cm-action-color)/15 active:bg-(--cm-action-color)/15',
    ghost: 'text-(--cm-action-color) hover:bg-(--cm-action-color)/10 active:bg-(--cm-action-color)/10 disabled:bg-transparent aria-disabled:bg-transparent',
    link: 'text-(--cm-action-color) hover:text-(--cm-action-color)/75 active:text-(--cm-action-color)/75',
};

function createSharedChatMessageTheme(nuxtApp: ReturnType<typeof useNuxtApp>) {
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

    const appConfig = useAppConfig();
    type ButtonUiConfig = {
        defaultVariants?: { variant?: string };
        variants?: Record<string, Record<string, unknown>>;
        slots?: { base?: string | string[]; leadingIcon?: string | string[] };
    };
    function actionButton(identifier: string, icon?: () => string, defaultColor = 'info', grouped = true) {
        const overrides = useThemeOverrides({
            component: 'button',
            context: 'message',
            identifier,
            isNuxtUI: true,
        });
        return computed(() => {
            const props = overrides.value;
            const buttonConfig = (appConfig.ui as { button?: ButtonUiConfig } | undefined)?.button;
            const color = String(props.color ?? defaultColor);
            const actionColor = { '--cm-action-color': `var(--ui-${color}, var(--ui-text))` };
            const variant = String(props.variant ?? buttonConfig?.defaultVariants?.variant ?? 'solid');
            const variants = buttonConfig?.variants;
            const className = mergeOverrideClasses(ACTION_BUTTON_BASE, [
                buttonConfig?.slots?.base,
                ACTION_VARIANTS[variant],
                variants?.color?.[color],
                variants?.variant?.[variant],
                grouped && 'not-only:first:rounded-e-none not-only:last:rounded-s-none not-last:not-first:rounded-none focus-visible:z-[1]',
                props.ui?.base,
                props.class ?? 'text-black dark:text-white/95',
            ]);
            return {
                attrs: {
                    type: 'button' as const,
                    class: className,
                    style: props.style ? [actionColor, props.style] : actionColor,
                    disabled: props.disabled === true || props.loading === true,
                    'data-slot': 'base',
                    'data-theme-target': props['data-theme-target'],
                    'data-theme-matches': props['data-theme-matches'],
                    'aria-disabled': props['aria-disabled'] as boolean | 'true' | 'false' | undefined,
                },
                icon: String(props.icon ?? icon?.() ?? ''),
                iconClass: mergeOverrideClasses('size-4 shrink-0', [buttonConfig?.slots?.leadingIcon, props.ui?.leadingIcon]),
            };
        });
    }

    const baseCopyButtonProps = actionButton('message.copy', () => copyIcon.value);
    const copiedButtonProps = computed(() => ({ ...baseCopyButtonProps.value, icon: copiedIcon.value }));
    const retryButtonProps = actionButton('message.retry', () => retryIcon.value);
    const continueButtonProps = actionButton('message.continue', () => continueIcon.value || 'heroicons:play-20-solid', 'success');
    const branchButtonProps = actionButton('message.branch', () => branchIcon.value);
    const editButtonProps = actionButton('message.edit', () => editIcon.value);
    const pluginActionButtonProps = actionButton('message.plugin-action');
    const versionButtonProps = actionButton('message.plugin-action', undefined, 'info', false);
    const userActions = useMessageActions({ role: 'user' });
    const assistantActions = useMessageActions({ role: 'assistant' });
    const actionIcons = computed(() => {
        const options = appConfig.icon as Partial<RuntimeOptions> | undefined;
        const prefix = options?.cssSelectorPrefix;
        const classes = new Map<string, string>();
        const preloads: { key: string; name: string }[] = [];
        if (options?.mode !== 'css' || prefix === undefined || options.size || options.class || options.customize ||
            Object.keys(options.attrs ?? {}).some(key => key !== 'aria-hidden')) return { classes, preloads };

        const actions = [
            { key: 'copy', name: baseCopyButtonProps.value.icon },
            { key: 'copied', name: copiedButtonProps.value.icon },
            { key: 'retry', name: retryButtonProps.value.icon },
            { key: 'continue', name: continueButtonProps.value.icon },
            { key: 'branch', name: branchButtonProps.value.icon },
            { key: 'edit', name: editButtonProps.value.icon },
            { key: 'usage', name: usageIcon.value },
            { key: 'memory', name: saveMemoryIcon.value },
            { key: 'previous', name: previousIcon.value },
            { key: 'next', name: nextIcon.value },
            ...userActions.value.map(action => ({ key: `user:${action.id}`, name: action.icon })),
            ...assistantActions.value.map(action => ({ key: `assistant:${action.id}`, name: action.icon })),
        ];
        for (const { key, name } of actions) {
            // Nuxt Icon CSS uses the resolved name verbatim. The view renders a
            // hidden UIcon for each name so Nuxt still loads and installs its CSS.
            if (name && !classes.has(name) && /^[a-z\d]+(?:-[a-z\d]+)*:[a-z\d]+(?:-[a-z\d]+)*$/.test(name) &&
                !(prefix && name.startsWith(prefix)) && !options.aliases?.[name] &&
                !nuxtApp.vueApp.component(name)) {
                preloads.push({ key, name });
                classes.set(name, `iconify ${prefix}${name}`);
            }
        }
        return { classes, preloads };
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
        actionIconClasses: computed(() => actionIcons.value.classes),
        actionIconPreloads: computed(() => actionIcons.value.preloads),
        userActions,
        assistantActions,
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
        versionButtonProps,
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
    const created = scope.run(() => createSharedChatMessageTheme(nuxtApp))!;
    cache.set(nuxtApp, created);
    if (import.meta.client) {
        nuxtApp.vueApp.onUnmount(() => {
            scope.stop();
            cache.delete(nuxtApp);
        });
    }
    return created;
}
