import { computed } from 'vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import type { ThemePlugin } from '~/plugins/90.theme.client';
import { CORE_APP_COMPONENT_DEFAULTS } from '~/theme/_shared/theme-components-registry';
import SidebarDefault from '~/components/sidebar/SideBar.vue';
import { hydrateInNextTask } from '~/utils/hydrate-in-next-task';
import SidebarCollapsedDefault from '~/components/sidebar/SideNavContentCollapsed.vue';

export function usePageShellTheme(themePlugin: ThemePlugin | undefined) {
    const SidebarExpanded = hydrateInNextTask(SidebarDefault);
    const SidebarCollapsed = hydrateInNextTask(SidebarCollapsedDefault);
    const sidebarExpandedComponent = computed(() => {
        const active = themePlugin?.activeComponents.value.sidebar;
        return !active || active === CORE_APP_COMPONENT_DEFAULTS.sidebar
            ? SidebarExpanded
            : active;
    });
    const sidebarCollapsedComponent = computed(() => {
        const active = themePlugin?.activeComponents.value['sidebar-collapsed'];
        return !active || active === CORE_APP_COMPONENT_DEFAULTS['sidebar-collapsed']
            ? SidebarCollapsed
            : active;
    });
    const dashboardModalComponent = computed(
        () =>
            themePlugin?.activeComponents.value['dashboard-modal'] ??
            CORE_APP_COMPONENT_DEFAULTS['dashboard-modal']
    );
    const systemPromptsModalComponent = computed(
        () =>
            themePlugin?.activeComponents.value['system-prompts-modal'] ??
            CORE_APP_COMPONENT_DEFAULTS['system-prompts-modal']
    );

    function button(identifier: string, fallback: Record<string, unknown>) {
        const overrides = themePlugin
            ? useThemeOverrides({
                  component: 'button',
                  identifier,
                  isNuxtUI: true,
              })
            : computed(() => ({} as Record<string, unknown>));
        return computed(() => ({ ...fallback, ...overrides.value }));
    }
    const base = {
        class: 'theme-btn',
        variant: 'ghost',
        size: 'sm',
        color: 'neutral',
        ui: { base: 'theme-btn' },
    };
    const sidebarToggleButtonProps = button('shell.sidebar-toggle', base);
    const newPaneButtonProps = button('shell.new-pane', base);
    const themeToggleButtonProps = button('shell.theme-toggle', base);
    const notificationButtonProps = computed(() => ({
        ...themeToggleButtonProps.value,
        square: true,
    }));
    const headerActionButtonProps = button('shell.header-action', {
        ...base,
        color: undefined,
    });
    const paneCloseButtonProps = button('shell.pane-close', {
        ...base,
        size: 'sm',
        ui: {
            base: 'theme-btn',
        },
    });

    return {
        sidebarExpandedComponent,
        sidebarCollapsedComponent,
        dashboardModalComponent,
        systemPromptsModalComponent,
        sidebarToggleButtonProps,
        newPaneButtonProps,
        themeToggleButtonProps,
        notificationButtonProps,
        headerActionButtonProps,
        paneCloseButtonProps,
    };
}
