import type { PluginContext, PortableSetupContext, PortablePluginDefinition } from '@or3/plugin-sdk';

declare const context: PluginContext;
// @ts-expect-error The typed overload must not fall through to an arbitrary callback.
context.hooks.onAction('workflow.execution:action:complete', (event: { workflow_id: number }) => void event);
// @ts-expect-error Typo in the event name.
context.hooks.onAction('workflow.execution:action:completed', () => undefined);
// @ts-expect-error Typo in the filter name.
context.hooks.onFilter('ai.tool.catalog:filter:turns', () => []);
// @ts-expect-error Pane apps require a labelled component.
context.contributions.register({ kind: 'ui.pane.app', id: 'x', definition: { totally: 'wrong' } });
// @ts-expect-error A command handler must be executable.
context.contributions.register({ kind: 'ui.command-palette.command', id: 'x', definition: { id: 'x', label: 'X', handler: 'x' } });

const setup: PortablePluginDefinition['setup'] = (portable: PortableSetupContext) => {
    portable.logger.info(portable.workspace.id);
    // @ts-expect-error Worker code cannot subscribe to trusted workspace changes.
    portable.workspace.onChange(() => undefined);
    // @ts-expect-error No portable generic event adapter.
    portable.events.on('settings.changed', () => undefined);
    // @ts-expect-error Worker code has no raw provider access.
    portable.ai.provider();
};
void setup;
