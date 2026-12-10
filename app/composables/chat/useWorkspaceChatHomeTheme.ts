import { computed, toValue, type MaybeRefOrGetter } from 'vue';
import { useNuxtApp } from '#imports';
import { resolveChatEmptyState } from '~/theme/_shared/chat-empty-state';
import { CORE_APP_COMPONENT_DEFAULTS } from '~/theme/_shared/theme-components-registry';
import type { WorkspaceHomeBlock, WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';

export function useWorkspaceChatHomeTheme(mode?: MaybeRefOrGetter<string>) {
    const theme = useNuxtApp().$theme;
    const definition = computed(() => {
        void theme.resolversVersion.value;
        return theme.getTheme(theme.activeTheme.value)?.chatEmptyState;
    });
    const appearance = computed(() => resolveChatEmptyState(definition.value, toValue(mode) ?? theme.current.value));
    const mediaVariants = computed(() => ({
        light: resolveChatEmptyState(definition.value, 'light'),
        dark: resolveChatEmptyState(definition.value, 'dark'),
    }));
    const hasCustomComponent = computed(() => {
        const component = theme.activeComponents.value['chat-empty-state'];
        return Boolean(component && component !== CORE_APP_COMPONENT_DEFAULTS['chat-empty-state']);
    });
    const themeLayout = computed<WorkspaceHomeLayout>(() => {
        const current = hasCustomComponent.value
            ? resolveChatEmptyState({}, 'light')
            : appearance.value;
        if (!current) return { version: 1, rows: [] };

        const intro: WorkspaceHomeBlock[] = [];
        if (current.hero) intro.push({ id: 'theme-hero', kind: 'artwork', themeSlot: 'hero' });
        if (current.accent) intro.push({ id: 'theme-accent', kind: 'artwork', themeSlot: 'accent' });
        if (current.heading) intro.push({ id: 'theme-heading', kind: 'heading' });
        else if (hasCustomComponent.value) intro.push({ id: 'theme-heading', kind: 'heading', text: 'New chat' });
        if (current.description) intro.push({ id: 'theme-description', kind: 'text' });

        const rows: WorkspaceHomeLayout['rows'] = [];
        if (intro.length) rows.push({
            id: 'theme-intro', columns: 1,
            cells: [{ id: 'theme-intro-cell', span: 1, blocks: intro }],
        });
        const cells = current.actions.map(action => ({
            id: 'theme-action-cell-' + action.id,
            span: 1 as const,
            blocks: [{ id: 'theme-action-' + action.id, kind: 'action' as const, actionId: action.id }],
        }));
        if (cells.length) rows.push({
            id: 'theme-actions',
            columns: current.layout === 'stacked' ? 1 : 3,
            cells,
        });
        return { version: 1, rows };
    });
    return { appearance, mediaVariants, themeLayout, hasCustomComponent };
}
