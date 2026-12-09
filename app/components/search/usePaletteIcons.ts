import { computed, type ComputedRef } from 'vue';
import { useIcon } from '~/composables/useIcon';
import type { IconToken } from '~/config/icon-tokens';
import type { PaletteResult } from '~/core/search/command-palette/types';

const COMMAND_ICON_TOKENS: Record<string, IconToken> = {
    'new-chat': 'sidebar.new_chat',
    'new-document': 'sidebar.new_note',
    'new-project': 'sidebar.new_folder',
    'new-system-prompt': 'chat.system_prompt.edit',
    'open-system-prompts': 'chat.system_prompt',
    'open-dashboard': 'dashboard.home',
    'open-image-library': 'dashboard.images',
    'open-theme-settings': 'dashboard.settings',
    'open-ai-settings': 'chat.model.catalog',
    'toggle-theme': 'shell.theme.dark',
    'workspace-new-tab': 'shell.tab.new',
    'workspace-close-tab': 'shell.tab.close',
    'workspace-reopen-tab': 'ui.refresh',
    'workspace-next-tab': 'ui.chevron.right',
    'workspace-previous-tab': 'ui.chevron.left',
    'workspace-new-split': 'shell.pane.add',
    'workspace-close-split': 'shell.pane.close',
};

/**
 * Palette icons resolve through the icon-token registry so each theme can swap
 * the whole set. Plugin-provided icons are respected when no token matches.
 */
export function usePaletteIcons(): {
    categoryIcons: ComputedRef<Record<string, string>>;
    iconForResult: (result: PaletteResult) => string;
    fallbackIcon: ComputedRef<string>;
} {
    const command = useIcon('palette.command');
    const chat = useIcon('palette.chat');
    const document = useIcon('palette.document');
    const project = useIcon('palette.project');
    const prompt = useIcon('palette.prompt');
    const workflow = useIcon('palette.workflow');
    const image = useIcon('palette.image');
    const setting = useIcon('palette.setting');
    const dashboard = useIcon('palette.dashboard');
    const fallbackIcon = useIcon('palette.result');
    const commandIcons = Object.fromEntries(
        Object.entries(COMMAND_ICON_TOKENS).map(([id, token]) => [id, useIcon(token)])
    );

    const categoryIcons = computed<Record<string, string>>(() => ({
        command: command.value,
        chat: chat.value,
        document: document.value,
        project: project.value,
        prompt: prompt.value,
        workflow: workflow.value,
        image: image.value,
        setting: setting.value,
        dashboard: dashboard.value,
    }));

    function iconForResult(result: PaletteResult): string {
        // Built-in commands have theme tokens; other commands keep the icon they supply.
        if (result.categoryId === 'command') {
            const icon = commandIcons[result.recordId]?.value ?? result.icon;
            if (icon) return icon;
        }
        return (
            categoryIcons.value[result.categoryId] ??
            result.icon ??
            fallbackIcon.value
        );
    }

    return { categoryIcons, iconForResult, fallbackIcon };
}
