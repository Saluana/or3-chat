import { computed, ref } from 'vue';
import type { UploadedImage } from '~/components/chat/chat-input/types';
import type { ToolDefinition } from '~/utils/chat/types';
import { captureWorkspaceOperation, workspaceFilesAvailable } from '~/utils/chat/workspace-access';
import { getActiveWorkspaceId } from '~/db/client';

// Explicit conversion keeps binary media out of the model transcript, including future turns.
export function useMediaReferences(input: {
    attachments(): UploadedImage[];
    tools(): ToolDefinition[];
    tab(): string | undefined | null;
    thread(): string | undefined | null;
    disposed(): boolean;
    initialize(): Promise<void>;
    insert(text: string): boolean;
    remove(index: number): void;
    failed(): void;
}) {
    const savingReferences = ref(false);
    const mediaReferences = computed(() => input.attachments().filter(file => file.status === 'ready' && file.hash
        && (file.kind === 'image' || file.kind === 'video') && input.tools().some(tool =>
            tool.function.name === 'generate_video' || (file.kind === 'image' && tool.function.name === 'generate_image'))));
    async function useReferences() {
        if (savingReferences.value || !mediaReferences.value.length) return;
        savingReferences.value = true;
        const tab = input.tab();
        const thread = input.thread();
        const files = mediaReferences.value.slice();
        try {
            if (!workspaceFilesAvailable()) throw new Error('Workspace Files unavailable.');
            const scope = captureWorkspaceOperation({ subject: null, workspaceId: getActiveWorkspaceId() ?? 'local',
                threadId: thread || 'media-draft', messageId: null, requestId: 'media', callId: 'media',
                abortSignal: new AbortController().signal });
            const { catalogWorkspaceFile } = await import('~/db/workspace-files');
            await input.initialize();
            const check = () => {
                scope.assertCurrent('write');
                if (input.disposed() || tab !== input.tab() || thread !== input.thread()
                    || !files.every(file => mediaReferences.value.includes(file))) throw new Error('Draft changed.');
            };
            const lines: string[] = [];
            for (const file of files) {
                check();
                const { post } = await catalogWorkspaceFile(scope, file.hash!);
                lines.push(file.kind + ' reference ' + post.id);
            }
            check();
            if (!input.insert(' ' + lines.join(', ') + ' ')) throw new Error('Editor unavailable.');
            for (const file of files) {
                const index = input.attachments().indexOf(file);
                if (index >= 0) input.remove(index);
            }
        } catch { input.failed(); }
        finally { savingReferences.value = false; }
    }
    return { savingReferences, mediaReferences, useReferences };
}
