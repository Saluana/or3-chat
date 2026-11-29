/** Cloud connections currently require a saved sign-in or key. This service is anonymous. */
export const microsoftLearn = {
    name: 'Microsoft Learn',
    url: 'https://learn.microsoft.com/api/mcp',
    task: 'Find answers in Microsoft documentation',
    starter: 'Use Microsoft Learn to explain how Azure Blob Storage works.',
    description: 'Microsoft documentation, learning paths and code examples.',
    capabilities: ['Search', 'Code examples', 'Documentation'],
};

export function isMicrosoftLearn(connector: { cloud: boolean; url: string }) {
    return !connector.cloud && connector.url === microsoftLearn.url;
}

const learnTasks: Record<string, string> = {
    microsoft_docs_search: 'Search Microsoft documentation',
    microsoft_code_sample_search: 'Find code examples',
    microsoft_docs_fetch: 'Read a documentation page',
};

const learnChips: Record<string, string> = {
    microsoft_docs_search: 'Search',
    microsoft_code_sample_search: 'Code examples',
    microsoft_docs_fetch: 'Documentation',
};

/** A short label for an enabled action, for the summary chips. */
export function connectorActionChip(connector: { cloud: boolean; url: string }, action: { name: string; label: string }) {
    if (isMicrosoftLearn(connector) && Object.hasOwn(learnChips, action.name)) return learnChips[action.name]!;
    return action.label;
}

export function connectorActionCopy(connector: { cloud: boolean; url: string }, action: {
    name: string; label: string; description: string; write?: boolean;
}) {
    const task = isMicrosoftLearn(connector) && Object.hasOwn(learnTasks, action.name) && learnTasks[action.name];
    if (task && !action.write) return { label: task };
    return {
        label: action.write ? `${action.label} — asks you first` : action.label,
        description: action.description !== action.label ? action.description : undefined,
    };
}
