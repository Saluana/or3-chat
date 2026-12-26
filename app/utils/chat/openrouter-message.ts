import type { ORContentPart, ORMessage as BuiltMessage } from '~/core/auth/openrouter-build';

type ORMessagePart = ORContentPart | { type: string; [key: string]: unknown };

// Permissive message type that accepts both strict ORMessage from openrouter-build
// and tool messages. Content is optional for tool role messages.
export type ORMessage = BuiltMessage | {
    role: string;
    content?: string | ORMessagePart[];
    name?: string;
    tool_call_id?: string;
    [key: string]: unknown;
};
