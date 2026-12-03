/** Review copy for trusted capabilities with authority beyond isolated clients. */
export const TRUSTED_PLUGIN_GRANT_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
    'chat.tool.card':
        'Shows interactive cards in chat replies for this plugin’s tools. A card can send a message for you when you interact with it.',
    'chat.tool.card.embed':
        'Cards can display content from the exact external origins listed in review.',
    'ui.workspace-profile.register': 'Register a workspace layout and navigation profile.',
    'ai.provider': 'Read the configured AI provider and its API key. The plugin receives the raw key.',
    'tools.use': 'List and execute enabled tools with their existing approval policy.',
    'jobs.background': 'Start, track and stop background work in this workspace.',
    'hooks.emit': 'Emit the approved workflow lifecycle events to the host.',
    'media.microphone.record': 'Show the microphone controls, play saved recordings, and save recordings to Files when you record.',
    'media.captures.metadata.read': 'Read filenames, dates, durations and sizes of captured audio in the active workspace.',
    'media.captures.play': 'Offer playback of saved workspace captures when you select a player.',
    'files.catalog.read': 'List saved files and documents, including Trash, and observe file lifecycle metadata in this workspace.',
    'files.catalog.write': 'Save, rename, index, trash, restore and permanently remove catalog entries; register file policy filters.',
    'files.actions.register': 'Add actions to saved file and document menus in this workspace.',
});

export function describePluginGrant(grant: string): string {
    const description = TRUSTED_PLUGIN_GRANT_DESCRIPTIONS[grant];
    return description ? `${grant}: ${description}` : grant;
}
