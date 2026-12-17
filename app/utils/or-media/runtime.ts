import { independentMedia, prepareMediaArgs } from '~~/shared/or-media/tools';
import { defineAsyncComponent } from 'vue';
import { defineTool, useToolRegistry } from '~/utils/chat/tools-public';
import { registerToolCardBinding } from '~/composables/chat/tool-cards';
import { captureWorkspaceOperation, workspaceFilesAvailable, type WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { importWorkspaceFile } from '~/db/workspace-files';
import type { MediaRegistration } from '~~/shared/or-media/contribution';
import { collectReferences } from './references';
import { generate, receiptKey } from './transport';
import { resolveMediaModel, registerModelTools } from './models';
import { guardSubmission } from './attempt';
import { clearReceipt, retainUnsaved, withActiveJob } from './recovery';

export async function saveMedia(scope: WorkspaceOperationScope, blob: Blob, storageKey: string) {
    scope.assertCurrent('write');
    const name = (blob.type === 'video/mp4' ? 'ORVideos' : 'ORImages') + '-' + Date.now() + '.' + blob.type.split('/')[1];
    const file = new File([blob], name, { type: blob.type });
    const saved = await importWorkspaceFile(scope, file, name).catch(error => {
        if (retainUnsaved(scope, storageKey, file, error))
            throw new Error('Generated but storage is full or the file is too large. Download the unsaved result now.');
        throw error;
    });
    scope.assertCurrent('write');
    return saved.post.id;
}

export function registerMediaPlugin({ plugin, execute }: MediaRegistration, assertActive: () => void = () => {}) {
    const { label, icon, tool, kind } = plugin;
    const definition = defineTool({ type: 'function', function: tool, runtime: 'client',
        ui: { label, icon, category: 'Media', defaultEnabled: false } });
    const registration = useToolRegistry().registerTool(definition, async (original, context) => {
        assertActive();
        const args = execute(structuredClone(original));
        if (!context.messageId || !context.threadId || !workspaceFilesAvailable())
            throw new Error('Open a chat with Workspace Files enabled.');
        const scope = captureWorkspaceOperation(context);
        scope.assertCurrent('write');
        const chosen = await resolveMediaModel(scope, kind, typeof args.model === 'string' ? args.model : undefined);
        const input = prepareMediaArgs(kind, chosen, args);
        const { refs, parents, model } = await collectReferences(plugin, input, scope, context, chosen);
        await context.assertToolAuthorized?.();
        assertActive();
        const key = receiptKey(scope, context.messageId, context.callId);
        const attempt = JSON.stringify([scope.workspaceId, scope.subject, context.threadId, context.messageId, kind]);
        const image = kind === 'image' ? { prompt: String(args.prompt), limit: context.generatedImageLimit,
            index: typeof args.imageIndex === 'number' ? args.imageIndex : undefined } : undefined;
        return guardSubmission(attempt, imageIndex => withActiveJob(key, async () => {
            try {
                const blob = await generate(plugin, input, refs, scope, key);
                await context.assertToolAuthorized?.();
                const fileId = await saveMedia(scope, blob, key);
                clearReceipt(key);
                return JSON.stringify({ kind, imageIndex, fileId, model, parents, workspaceId: scope.workspaceId,
                    summary: 'Saved to Files and displayed in chat. Use fileId for follow-up edits.' });
            } catch (error) {
                const detail = error instanceof Error ? error.message : 'Unknown generation error.';
                throw new Error(model + ' — ' + detail + ' Do not retry automatically.');
            }
        }), image);
    }, {
        runtime: 'client', requiresChatOptIn: true, timeoutMs: kind === 'video' ? 900_000 : 210_000,
        supportsParallel: args => independentMedia(kind, args),
    });
    try {
        const card = registerToolCardBinding({ tool: tool.name, ownerPluginId: null, label, chrome: 'none', placement: 'inline', renderWhile: 'always',
            source: { kind: 'page', readSavedResult: true,
                module: { mount() {}, component: defineAsyncComponent(() => import('./MediaCard.vue')) } } });
        try {
            const disposeModels = registerModelTools();
            let disposed = false;
            return () => {
                if (disposed) return;
                disposed = true;
                disposeModels();
                card.dispose();
                registration.dispose();
            };
        } catch (error) { card.dispose(); throw error; }
    } catch (error) {
        registration.dispose();
        throw error;
    }
}
