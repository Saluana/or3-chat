import type { PluginGrant } from '@or3/plugin-sdk';

/** Plain-language permission descriptions for Shop and grant review. */
const descriptions = {
    'ui.dashboard.register': 'Add pages to the dashboard.',
    'ui.sidebar.register': 'Add items to the sidebar.',
    'ui.pane.register': 'Add panes to the workspace.',
    'ui.card.register': 'Add cards to the interface.',
    'ui.action.register': 'Add actions to the interface.',
    'ui.command-palette.register': 'Add actions to the command palette.',
    'chat.tool.card':
        'Shows interactive cards in chat replies for this plugin’s tools. A card can send a message for you when you interact with it.',
    'chat.tool.card.embed':
        'Cards can display content from the exact external origins listed in review.',
    'ui.workspace-profile.register': 'Register a workspace layout and navigation profile.',
    'ai.images.generate': 'Send prompts and selected JPEGs for image generation billed to the configured OpenAI account.',
    'ai.provider': 'Use the configured AI provider. Cloud requests run through the server. On local installations this permission can expose your raw API key.',
    'tools.use': 'List and execute enabled tools with their existing approval policy.',
    'jobs.background': 'Start, track and stop background work in this workspace.',
    'hooks.emit': 'Emit the approved workflow lifecycle events to the host.',
    'ui.toast': 'Show brief notifications.',
    'ui.confirm': 'Ask you to confirm an action.',
    'ui.progress': 'Show progress for plugin actions.',
    'panes.open': 'Open workspace panes.',
    'commands.register': 'Add commands.',
    'commands.run.public': 'Run commands that other plugins make public.',
    'chat.create': 'Create chats.',
    'chat.read': 'Read chats and their messages.',
    'chat.message.write': 'Write chat messages.',
    'chat.message.renderer': 'Customize how chat messages are displayed.',
    'chat.editor.extension': 'Add features to the chat editor.',
    'workspace.read': 'Read workspace information.',
    'workspace.switch': 'Switch the active workspace.',
    'workspace.connections.read': 'Read workspace connections, including access tokens that can control connected machines.',
    'workspace.connections.manage': 'Manage workspace connections.',
    'events.register': 'Listen for app events.',
    'ai.models': 'List available AI models.',
    'ai.complete': 'Send requests to AI models.',
    'secrets.read': 'Read secrets stored for this plugin.',
    'secrets.write': 'Save or remove secrets stored for this plugin.',
    'secrets.use': 'Use a saved secret in an approved request.',
    'media.microphone.record': 'Show the microphone controls, play saved recordings, and save recordings to Files when you record.',
    'media.captures.metadata.read': 'Read filenames, dates, durations and sizes of captured audio in the active workspace.',
    'media.captures.play': 'Offer playback of saved workspace captures when you select a player.',
    'files.import.local': 'Read files you choose from this device.',
    'files.read.workspace': 'Read saved workspace files selected in the pane or referenced in an enabled chat tool call.',
    'files.export.workspace': 'Save processed results to Files when an enabled chat tool uses files you reference.',
    'files.export.local': 'Download a processed file when you select Download.',
    'recordings.metadata.read': 'Read the names, dates, durations and sizes of saved voice recordings for an enabled tool.',
    'files.catalog.read': 'List saved files and documents, including Trash, and observe file lifecycle metadata in this workspace.',
    'files.catalog.write': 'Save, rename, index, trash, restore and permanently remove catalog entries; register file policy filters.',
    'files.actions.register': 'Add actions to saved file and document menus in this workspace.',
    'files.pick': 'Request a saved-file picker (currently unavailable).',
    'files.read': 'Read saved files.',
    'files.write': 'Save files.',
    'network.stream': 'Stream responses from external services.',
    'activity.register': 'Add entries to the activity list.',
    'documents.read': 'Read workspace documents.',
    'documents.write': 'Create or edit workspace documents.',
    'tools.register.client': 'Add tools the assistant can use in chat.',
    'tools.register.server': 'Add tools that run on the server.',
    'tools.model.register': 'Add tools that AI models can call.',
    'posts.read': 'Read workspace posts.',
    'posts.write': 'Create or edit workspace posts.',
    'hooks.register': 'Listen for supported workflow events.',
    'network.http': 'Send requests to external services.',
    'storage.read': 'Read data saved by this plugin.',
    'storage.write': 'Save or remove data stored by this plugin.',
    'settings.read': 'Read settings for this plugin.',
    'settings.write': 'Change settings for this plugin.',
} satisfies Record<PluginGrant, string>;

export const TRUSTED_PLUGIN_GRANT_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze(descriptions);

export function describePluginGrant(grant: string): string {
    const description = TRUSTED_PLUGIN_GRANT_DESCRIPTIONS[grant];
    return description ? `${grant}: ${description}` : grant;
}

/** Signed authority stores destination scopes in the historical pathPrefixes field. */
export function describeDestinationScopes(scopes: readonly string[]): string {
    return scopes.length ? `Scopes: ${scopes.join(', ')}` : 'No scopes declared';
}
