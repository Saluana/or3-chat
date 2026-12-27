/** Review state-changing commands even when the user pasted them directly. */
export function agentCommandWarning(name: string, hasArgs: boolean, channel = false): string | undefined {
    // A channel agent runs only what its menu lists. The rest changes just this chat.
    if (channel && name !== 'compact') return undefined;
    switch (name) {
        case 'clear': case 'new': case 'reset':
            return 'This clears the agent’s conversation context. Previous messages may still appear in OR3.';
        case 'undo': case 'rollback':
            return 'This can remove earlier turns or revert changes in the agent’s session.';
        case 'logout':
            return 'This signs the agent out on this computer and can affect other conversations.';
        case 'retry': case 'redo':
            return 'This runs the previous request again and may repeat actions or incur additional charges.';
        case 'compact': case 'compress':
            return 'This replaces older context with a summary. Some details may be lost.';
        case 'delete': case 'purge':
            return 'This can permanently remove data from the agent.';
        case 'mcp': case 'model':
            if (hasArgs) return 'This can change the agent’s settings or connections on this computer.';
    }
}
