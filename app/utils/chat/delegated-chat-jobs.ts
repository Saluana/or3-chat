import { shallowReactive } from 'vue';
import type { SendResult } from './types';
import type { useChat } from '~/composables/chat/useAi';

type Controller = ReturnType<typeof useChat>;
export type DelegatedChatJob = {
    threadId: string;
    parentThreadId?: string;
    callId?: string;
    workspaceId: string;
    workspaceGeneration: number;
    assertOrigin: () => void;
    content: string;
    retryMessageId?: string;
    model: string;
    thinking: boolean;
    reasoningEffort?: string | null;
    signal: AbortSignal;
    controller?: Controller;
    resolve: (result: SendResult) => void;
    reject: (error: Error) => void;
    abort: () => void;
    stopWorkspace: () => void;
};

// Kept apart from the runtime so the app root can watch for jobs without
// evaluating the database client in the first startup task.
// The root-owned host mounts one setup-bound controller for each active job.
// Removing an entry tears down its component and all of its subscriptions.
export const delegatedJobs = shallowReactive(new Map<string, DelegatedChatJob>());
export function hasDelegatedChatJobs(): boolean { return delegatedJobs.size > 0; }
