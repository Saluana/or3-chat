import type { ChatMessage } from '~/utils/chat/types';
import type {
    ProjectSettings,
    ProjectContextReceipt,
} from '~~/shared/projects/workspace';

export interface ProjectContextSnapshot {
    projectId: string;
    workspaceId: string;
    settings: ProjectSettings;
    messages: ChatMessage[];
    receipt: ProjectContextReceipt;
    marker: string;
    requiredSourceIds: string[];
    /** Manual entries precede automatic recall in the selected memories. */
    manualMemoryCount?: number;
    /** Order of reusable instructions and text references in the model prompt. */
    promptPrefixIndexes?: number[];
    purpose?: 'handoff';
}
