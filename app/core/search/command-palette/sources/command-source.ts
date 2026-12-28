import {
    listPaletteCommands,
    registerPaletteCommand,
} from '../registry';
import type { RegistrationHandle } from '~~/shared/plugins/registration-handle';
import {
    projectProfileItems,
    resolvedWorkspaceProfile,
} from '~/core/workspace-profiles/projection';
import {
    CORE_PALETTE_CATEGORIES,
    type PaletteCommandHandler,
    type PaletteResource,
    type PaletteSearchSource,
    type RegisteredPaletteCommand,
} from '../types';

/** Keep empty-query suggestions and indexed commands on the same profile. */
export function listProfileCommands() {
    const projected = projectProfileItems('commands', listPaletteCommands());
    const pinned = new Set(resolvedWorkspaceProfile.value.commands.pinned);
    const ordered = [
        ...projected.filter((command) => pinned.has(command.id)),
        ...projected.filter((command) => !pinned.has(command.id)),
    ];
    return { ordered, pinned };
}

/**
 * Command source indexes registered palette commands (core + plugins).
 */
export function createCommandPaletteSource(): PaletteSearchSource {
    return {
        id: 'command',
        label: 'Commands',
        category: CORE_PALETTE_CATEGORIES.find((c) => c.id === 'command')!,
        order: 10,
        async load(context) {
            context.signal?.throwIfAborted();
            const { ordered, pinned } = listProfileCommands();
            return ordered.map((command) => {
                const resource = commandToResource(command);
                return {
                    ...resource,
                    metadata: {
                        ...resource.metadata,
                        pinned: pinned.has(command.id),
                    },
                };
            });
        },
    };
}

export function commandToResource(
    command: RegisteredPaletteCommand
): PaletteResource {
    return {
        key: `command:${command.id}`,
        sourceId: 'command',
        categoryId: 'command',
        recordId: command.id,
        title: command.label,
        subtitle: command.description,
        content: command.description,
        keywords: command.keywords,
        icon: command.icon,
        updatedAt: 0,
        primaryAction: {
            id: `command:run:${command.id}`,
            label: command.label,
            icon: command.icon,
            closeOnSuccess: command.closeOnSuccess,
            target: {
                kind: 'command',
                commandId: command.id,
                expectedPluginGeneration: command.pluginGeneration,
            },
        },
        secondaryActions: [],
        metadata: {
            pluginId: command.pluginId ?? null,
        },
    };
}

export interface CoreCommandSpec {
    id: string;
    label: string;
    description?: string;
    keywords?: readonly string[];
    icon?: string;
    order: number;
    enabled?: boolean;
    closeOnSuccess?: boolean;
    handler: PaletteCommandHandler;
}

/**
 * Register built-in palette commands. Feature-disabled commands are skipped.
 */
export function registerCorePaletteCommands(
    specs: readonly CoreCommandSpec[]
): RegistrationHandle[] {
    const handles: RegistrationHandle[] = [];
    for (const spec of specs) {
        if (spec.enabled === false) continue;
        handles.push(
            registerPaletteCommand(
                {
                    id: spec.id,
                    label: spec.label,
                    description: spec.description,
                    keywords: spec.keywords,
                    icon: spec.icon,
                    order: spec.order,
                    closeOnSuccess: spec.closeOnSuccess,
                },
                spec.handler
            )
        );
    }
    return handles;
}

export function createDefaultCoreCommandSpecs(deps: {
    isFeatureEnabled?: (feature: string) => boolean;
    toggleTheme?: () => Promise<void> | void;
    openDashboard?: () => Promise<void> | void;
    openImageLibrary?: () => Promise<void> | void;
    openThemeSettings?: () => Promise<void> | void;
    openAiSettings?: () => Promise<void> | void;
    newChat?: () => Promise<void> | void;
    newDocument?: () => Promise<void> | void;
    newProject?: () => Promise<void> | void;
    openSystemPrompts?: () => Promise<void> | void;
    newSystemPrompt?: () => Promise<void> | void;
    newTab?: () => Promise<void> | void;
    closeTab?: () => Promise<void> | void;
    reopenClosedTab?: () => Promise<void> | void;
    nextTab?: () => Promise<void> | void;
    previousTab?: () => Promise<void> | void;
    newSplit?: () => Promise<void> | void;
    closeSplit?: () => Promise<void> | void;
}): CoreCommandSpec[] {
    const enabled = deps.isFeatureEnabled ?? (() => true);
    const wrap =
        (fn?: () => Promise<void> | void): PaletteCommandHandler =>
        async () => {
            if (!fn) {
                return {
                    ok: false,
                    error: {
                        code: 'navigation-failed',
                        message: 'Command host handler is unavailable',
                    },
                };
            }
            try {
                await fn();
                return { ok: true };
            } catch (error) {
                return {
                    ok: false,
                    error: {
                        code: 'execution-failed',
                        message:
                            error instanceof Error
                                ? error.message
                                : 'Command failed',
                        cause: error,
                    },
                };
            }
        };

    return [
        {
            id: 'new-chat',
            label: 'New chat',
            description: 'Start a new chat thread',
            icon: 'i-lucide-plus',
            order: 10,
            handler: wrap(deps.newChat),
        },
        {
            id: 'new-document',
            label: 'New document',
            description: 'Create a new document',
            icon: 'i-lucide-file-plus',
            order: 20,
            enabled: enabled('documents') && enabled('workspaceWrite'),
            handler: wrap(deps.newDocument),
        },
        {
            id: 'new-project',
            label: 'New project',
            description: 'Create a new project',
            icon: 'i-lucide-folder-plus',
            order: 30,
            enabled: enabled('workspaceWrite'),
            handler: wrap(deps.newProject),
        },
        {
            id: 'new-system-prompt',
            label: 'New system prompt',
            description: 'Create and edit a new system prompt',
            keywords: ['prompt', 'instructions', 'system'],
            icon: 'i-lucide-file-plus-2',
            order: 35,
            handler: wrap(deps.newSystemPrompt),
        },
        {
            id: 'open-system-prompts',
            label: 'Open system prompts',
            description: 'Browse and manage the system prompt library',
            keywords: ['prompt', 'instructions', 'library', 'favorite', 'tags'],
            icon: 'i-lucide-scroll-text',
            order: 36,
            handler: wrap(deps.openSystemPrompts),
        },
        {
            id: 'open-dashboard',
            label: 'Open dashboard',
            description: 'Open the dashboard overlay',
            icon: 'i-lucide-layout-dashboard',
            order: 40,
            enabled: enabled('dashboard'),
            handler: wrap(deps.openDashboard),
        },
        {
            id: 'open-image-library',
            label: 'Open image library',
            description: 'Browse workspace images',
            icon: 'i-lucide-images',
            order: 50,
            enabled: enabled('dashboard'),
            handler: wrap(deps.openImageLibrary),
        },
        {
            id: 'open-theme-settings',
            label: 'Open theme settings',
            description: 'Configure theme appearance',
            keywords: ['theme', 'dark', 'light'],
            icon: 'i-lucide-palette',
            order: 60,
            enabled: enabled('dashboard'),
            handler: wrap(deps.openThemeSettings),
        },
        {
            id: 'open-ai-settings',
            label: 'Open AI settings',
            description: 'Configure AI providers and models',
            keywords: ['ai', 'model', 'openrouter'],
            icon: 'i-lucide-bot',
            order: 70,
            enabled: enabled('dashboard'),
            handler: wrap(deps.openAiSettings),
        },
        {
            id: 'toggle-theme',
            label: 'Toggle light/dark theme',
            description: 'Switch between light and dark mode',
            keywords: ['theme', 'dark', 'light', 'mode'],
            icon: 'i-lucide-sun-moon',
            order: 80,
            handler: wrap(deps.toggleTheme),
        },
        {
            id: 'workspace-new-tab',
            label: 'New tab',
            description: 'Open a new blank chat tab',
            keywords: ['workspace', 'chat'],
            icon: 'i-lucide-panel-top-open',
            order: 90,
            enabled: enabled('workspaceTabs'),
            handler: wrap(deps.newTab),
        },
        {
            id: 'workspace-close-tab',
            label: 'Close tab',
            description: 'Close the active workspace tab',
            keywords: ['workspace'],
            icon: 'i-lucide-x',
            order: 91,
            enabled: enabled('workspaceTabs'),
            handler: wrap(deps.closeTab),
        },
        {
            id: 'workspace-reopen-tab',
            label: 'Reopen closed tab',
            description: 'Restore the most recently closed workspace tab',
            keywords: ['workspace', 'undo'],
            icon: 'i-lucide-rotate-ccw',
            order: 92,
            enabled: enabled('workspaceTabs'),
            handler: wrap(deps.reopenClosedTab),
        },
        {
            id: 'workspace-next-tab',
            label: 'Next tab',
            description: 'Activate the next workspace tab',
            keywords: ['workspace'],
            icon: 'i-lucide-arrow-right',
            order: 93,
            enabled: enabled('workspaceTabs'),
            handler: wrap(deps.nextTab),
        },
        {
            id: 'workspace-previous-tab',
            label: 'Previous tab',
            description: 'Activate the previous workspace tab',
            keywords: ['workspace'],
            icon: 'i-lucide-arrow-left',
            order: 94,
            enabled: enabled('workspaceTabs'),
            handler: wrap(deps.previousTab),
        },
        {
            id: 'workspace-new-split',
            label: 'New split',
            description: 'Open a new visible workspace split',
            keywords: ['workspace', 'pane'],
            icon: 'i-lucide-columns-2',
            order: 95,
            enabled: enabled('workspaceTabs'),
            handler: wrap(deps.newSplit),
        },
        {
            id: 'workspace-close-split',
            label: 'Close split',
            description: 'Close the active workspace split',
            keywords: ['workspace', 'pane'],
            icon: 'i-lucide-panel-right-close',
            order: 96,
            enabled: enabled('workspaceTabs'),
            handler: wrap(deps.closeSplit),
        },
    ];
}
