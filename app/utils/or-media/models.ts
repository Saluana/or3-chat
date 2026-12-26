import { uploadHashes } from '~~/shared/chat/upload-references';
import { compatibleVideoDefault, kindField, searchDefinition, rulesDefinition } from '~~/shared/or-media/tools';
import { getKvByName, setKvByName } from '~/db/kv';
import { defineTool, useToolRegistry } from '~/utils/chat/tools-public';
import { captureWorkspaceOperation, type WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { cachedCatalog, modelOption, modelRules, publicCatalog, searchModels, selectModel, type MediaModel } from '~~/shared/or-media/catalog';
import { routerBase } from '~~/shared/or-media/provider';
import type { MediaKind } from '~~/shared/or-media/types';
import { mediaPlugin, registeredMedia } from '~~/shared/or-media/registry';

const catalog = cachedCatalog();

const preference = (scope: WorkspaceOperationScope, kind: MediaKind) =>
    'or-media:default:' + kind + ':' + (scope.subject ?? 'local');

async function savedModel(scope: WorkspaceOperationScope, kind: MediaKind) {
    const row = await getKvByName(preference(scope, kind), scope.db);
    scope.assertCurrent();
    return !row?.deleted && row?.value || undefined;
}

export async function defaultModel(scope: WorkspaceOperationScope, kind: MediaKind, fallback = mediaPlugin(kind)?.defaultModel) {
    return await savedModel(scope, kind) ?? fallback;
}

export async function availableModels(scope: WorkspaceOperationScope, kind: MediaKind) {
    scope.assertCurrent();
    if (import.meta.env.OR3_STATIC_BUILD) {
        const models = await publicCatalog(kind, routerBase);
        scope.assertCurrent();
        return models;
    }
    const models = await catalog(JSON.stringify([kind, scope.workspaceId, scope.generation, scope.subject]), async () => {
        const response = await fetch('/api/openrouter/media', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
            headers: { 'Content-Type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
            body: JSON.stringify({ workspaceId: scope.workspaceId, kind, catalog: true, args: {}, refs: {} }),
        });
        if (!response.ok) throw new Error('Could not load OpenRouter ' + kind + ' models (HTTP ' + response.status + ').');
        return (await response.json() as { models: MediaModel[] }).models;
    });
    scope.assertCurrent();
    return models;
}

export async function resolveMediaModel(scope: WorkspaceOperationScope, kind: MediaKind, model?: string, fallback?: string,
    args?: Record<string, unknown>) {
    const [rows, id] = await Promise.all([availableModels(scope, kind), model ?? defaultModel(scope, kind, fallback)]);
    if (!id) throw new Error("No default media model.");
    const selected = selectModel(rows, id);
    return kind === 'video' && !model && fallback && args
        ? compatibleVideoDefault(rows, selected, fallback, args) : selected;
}

const search = defineTool<{ kind: MediaKind; query?: string; provider?: string; offset?: number }>(searchDefinition);
const rules = defineTool<{ kind: MediaKind; model?: string }>(rulesDefinition);
const setDefault = defineTool<{ kind: MediaKind; model: string }>({
    type: 'function', runtime: 'client', ui: { label: 'Set default media model', category: 'Media', defaultEnabled: false },
    function: {
        name: 'set_media_default',
        description: 'Only on an explicit request to change a default, save the exact image or video model ID from search_media_models for this user in this workspace. Use reset to restore the built-in choice. Never call for one-off requests.',
        parameters: { type: 'object', required: ['kind', 'model'], additionalProperties: false, properties: {
            kind: kindField, model: { type: 'string', maxLength: modelOption.maxLength, description: 'Exact model ID or reset.' },
        } },
    },
});

// Both source plugins share these helpers, even when hot reloaded.
const owners = new Set<symbol>();
let dispose: (() => void) | undefined;
export function registerModelTools() {
    const owner = Symbol();
    if (!owners.size) {
        const registry = useToolRegistry();
        const options = { runtime: 'client' as const, requiresChatOptIn: true, timeoutMs: 15000,
            get enabledWith() { return registeredMedia().map(p => p.tool.name); } };
        const reader = registry.registerTool(search, async ({ kind, query, provider, offset }, context) => {
            const scope = captureWorkspaceOperation(context);
            const [rows, id] = await Promise.all([availableModels(scope, kind), defaultModel(scope, kind)]);
            return JSON.stringify({ kind, defaultModel: id, ...searchModels(kind, rows, query, provider, offset) });
        }, options);
        const registrations = [reader];
        const cleanup = () => { for (const registration of registrations) registration.dispose(); };
        try {
            registrations.push(registry.registerTool(rules, async ({ kind, model }, context) => {
                const scope = captureWorkspaceOperation(context);
                const selected = await resolveMediaModel(scope, kind, model);
                return JSON.stringify(modelRules(kind, selected));
            }, options));
            const writer = registry.registerTool(setDefault, async ({ kind, model }, context) => {
                const scope = captureWorkspaceOperation(context);
                scope.assertCurrent('write');
                const id = model === 'reset' ? mediaPlugin(kind)?.defaultModel : model;
                if (!id) throw new Error('No default media model.');
                const chosen = selectModel(await availableModels(scope, kind), id);
                await context.assertToolAuthorized?.();
                scope.assertCurrent('write');
                await setKvByName(preference(scope, kind), model === 'reset' ? null : chosen.id, scope.db, {
                    signal: scope.signal, isValid() {
                        try { scope.assertCurrent('write'); return true; } catch { return false; }
                    },
                });
                return JSON.stringify({ kind, defaultModel: await defaultModel(scope, kind), name: chosen.name });
            }, options);
            registrations.push(writer);
            dispose = cleanup;
        } catch (error) { cleanup(); throw error; }
    }
    owners.add(owner);
    return () => { if (owners.delete(owner) && !owners.size) { dispose?.(); dispose = undefined; } };
}

export function warmMediaCatalog(workspaceId: string, threadId: string, messageId: string, abortSignal: AbortSignal, kind: MediaKind) {
    const scope = captureWorkspaceOperation({ subject: null, workspaceId, threadId, messageId, projectId: null,
        callId: messageId, requestId: messageId, abortSignal });
    scope.assertCurrent('write');
    return availableModels(scope, kind);
}

export async function captureMediaDefaults(workspaceId: string, threadId: string, messageId: string, abortSignal: AbortSignal) {
    const scope = captureWorkspaceOperation({ subject: null, workspaceId, threadId, messageId, projectId: null,
        callId: messageId, requestId: messageId, abortSignal });
    scope.assertCurrent('write');
    for (const kind of new Set(registeredMedia().map(plugin => plugin.kind))) void availableModels(scope, kind).catch(() => {});
    // Send only explicit choices. Each admitted tool supplies its own fallback.
    const [image, video] = await Promise.all([savedModel(scope, 'image'), savedModel(scope, 'video')]);
    scope.assertCurrent('write');
    const { resolveThreadProjection } = await import('~/utils/chat/compaction/history');
    const { messages } = await resolveThreadProjection(threadId, scope.db, messageId);
    const { priorMediaProofs } = await import('./references');
    const prior = await priorMediaProofs(messages, threadId, messageId, scope);
    const uploads = messages.filter(m => uploadHashes(m, threadId).length > 0)
        .map(m => m.id).slice(-100);
    scope.assertCurrent('write');
    return { image, video, prior, ...(uploads.length && { uploads }) };
}
