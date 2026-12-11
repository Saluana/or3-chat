import { shallowReactive } from 'vue';

// Request and job lifetimes overlap during handoff. Keep each owner separate
// and retain only identifiers, never a stream subscriber or a view reference.
export const activeChatRuns = shallowReactive(new Map<string, {
    workspaceId?: string;
    userId?: string;
    threadId: string;
    starting?: boolean;
}>());
