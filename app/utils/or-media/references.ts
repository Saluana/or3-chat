import { mediaKindForTool } from '~~/shared/or-media/registry';
import { readPortableWorkspaceFile, portableChatFileAccess } from '~/composables/plugins/portable-workspace-files';
import { getFileBlob } from '~/db/files';
import { matchesToolResultStorage, readToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { parseToolRoutingCall, TOOL_ROUTING_TOOL } from '~~/shared/chat/tool-routing';
import { readToolCardStates } from '~~/shared/chat/tool-card-data';
import { resolveThreadProjection } from '~/utils/chat/compaction/history';
import type { ToolExecutionContext } from '~/utils/chat/types';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { MAX_REFERENCE_BYTES, mediaType } from '~~/shared/or-media/provider';
import type { MediaKind, MediaPlugin } from '~~/shared/or-media/types';
import { checkReferenceSize, type MediaModel } from '~~/shared/or-media/catalog';

interface GeneratedFile { fileId: string; kind: MediaKind }

function recoveredClip(data: unknown, id: string) {
    const cards = readToolCardStates((data as { tool_cards?: unknown }).tool_cards);
    return !!(cards?.[id]?.state as { recoveredFileId?: unknown } | undefined)?.recoveredFileId;
}

async function verifiedFileId(scope: WorkspaceOperationScope, kind: MediaKind, stored: string,
    identity: { threadId: string; parentAssistantId: string; callId: string }) {
    try {
        const result = await readToolResultStorage(stored, id => scope.db.kv.get(id));
        if (!matchesToolResultStorage(stored, result, identity)) return;
        const value = JSON.parse(result) as Record<string, unknown>;
        if (value.workspaceId === scope.workspaceId && value.kind === kind && typeof value.fileId === 'string')
            return value.fileId;
    } catch { /* Truncated results grant no access. */ }
}

export async function priorOutputs(rows: { id: string; role: string; thread_id: string; deleted?: unknown; data?: unknown }[],
    threadId: string, scope: WorkspaceOperationScope, requested?: ReadonlyMap<string, MediaKind>): Promise<GeneratedFile[]> {
    const files: GeneratedFile[] = [];
    const remaining = requested && new Map(requested);
    // Search newest first. An unverifiable latest result must never select an older file.
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i]!;
        if (row.deleted || row.role !== 'assistant' || row.thread_id !== threadId) continue;
        const calls = (row.data as { tool_calls?: unknown } | null)?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (let j = calls.length - 1; j >= 0; j--) {
            const call = calls[j] as { id?: string; name?: string; args?: string; status?: string; result?: string } | null;
            if (!call?.id) continue;
            const routed = call.name === TOOL_ROUTING_TOOL ? parseToolRoutingCall(call.args) : undefined;
            const name = routed?.action === 'call' ? routed.name : call.name;
            const kind = mediaKindForTool(name);
            if (!kind || (remaining && ![...remaining.values()].includes(kind))) continue;
            const latest = 'latest:' + kind;
            if (call.status !== 'complete') {
                // Card state can signal a recovered clip, but cannot grant file access.
                if (!recoveredClip(row.data, call.id)) continue;
            } else if (typeof call.result === 'string') {
                const fileId = await verifiedFileId(scope, kind, call.result, { threadId, parentAssistantId: row.id, callId: call.id });
                if (fileId) {
                    files.push({ fileId, kind });
                    remaining?.delete(latest);
                    if (remaining?.get(fileId) === kind) remaining.delete(fileId);
                    if (remaining?.size === 0) return files.reverse();
                }
            }
            if (remaining?.has(latest))
                throw new Error('The latest ' + kind + ' cannot be verified. Attach it from Files or wait for sync.');
        }
    }
    return files.reverse();
}

function inline(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Could not read the reference.'));
        reader.readAsDataURL(blob);
    });
}

// Resolve authorized labels without fetching originals here. The model-specific builder below
// remains authoritative for which originals may be downloaded and encoded.
export function prepareReferenceAccess(scope: WorkspaceOperationScope, context: ToolExecutionContext, args: Record<string, unknown>) {
    const refs = [args.source, args.appendTo, args.videoReference, args.firstFrame, args.lastFrame,
        ...(Array.isArray(args.references) ? args.references as unknown[] : [])].filter(ref => typeof ref === 'string');
    return refs.length ? portableChatFileAccess(scope, context, refs, { allowThreadUploads: true }) : undefined;
}

export async function collectReferences(plugin: MediaPlugin, args: Record<string, unknown>,
    scope: WorkspaceOperationScope, context: ToolExecutionContext, selected: MediaModel,
    prepared?: Awaited<ReturnType<typeof portableChatFileAccess>>) {
    const requested = new Map<string, MediaKind>();
    const { model } = plugin.build(args, (id, kind) => { requested.set(id, kind); return ''; });
    const refs: Record<string, string> = {};
    const parents: string[] = [];
    if (!requested.size) return { refs, parents, model };
    const { threadId, messageId } = context;
    if (!threadId || !messageId) throw new Error('Open the originating chat.');
    const access = prepared ?? await portableChatFileAccess(scope, context, [...requested.keys()], { allowThreadUploads: true });
    const historical = new Map([...requested].filter(([ref]) => !access.resolve(ref)));
    let previous: GeneratedFile[] = [];
    if (historical.size) {
        const { messages } = await resolveThreadProjection(threadId, scope.db, messageId);
        // Each numbered edit starts from the same previous image, never its sibling.
        const source = plugin.kind === 'image' && args.imageIndex && historical.has('latest:image')
            ? messages.filter(row => row.id !== messageId) : messages;
        previous = await priorOutputs(source, threadId, scope, historical);
    }
    // Validate every file and the combined budget before
    // fetching originals, then encode concurrently in the original prompt order.
    const files = await Promise.all([...requested].map(async ([ref, kind]) => {
        scope.assertCurrent('write');
        const prior = previous.findLast(file => file.kind === kind && (ref === 'latest:' + kind || ref === file.fileId));
        const id = prior?.fileId ?? access.resolve(ref);
        if (!id) throw new Error('Attach the file or include its saved file ID in your message before running this tool.');
        // Attachments may belong to the message without a Files catalog entry.
        const hash = access.attachments.get(id);
        if (!hash) {
            const file = await readPortableWorkspaceFile(scope, id);
            if (!file) throw new Error('Select an available reference from this chat or Files.');
            if (kind === 'image') checkReferenceSize(selected, file.width, file.height);
            return { id, hash: file.hash, ref, kind, size: file.size };
        }
        const meta = await scope.db.file_meta.get(hash);
        if (!meta || meta.deleted) throw new Error('Reference is unavailable.');
        if (kind === 'image') checkReferenceSize(selected, meta.width, meta.height);
        return { id, hash, ref, kind, size: meta.size_bytes };
    }));
    if (files.reduce((total, file) => total + file.size, 0) > MAX_REFERENCE_BYTES)
        throw new Error('References must total at most 20 MiB.');
    const encoded = await Promise.all(files.map(async ({ hash, kind, size }) => {
        scope.assertCurrent('write');
        const blob = await getFileBlob(hash, scope.db, { returnBeforeCache: true });
        scope.assertCurrent('write');
        if (!blob || blob.size !== size) throw new Error('Reference is unavailable.');
        const mime = mediaType(kind, new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
        return inline(blob.type === mime ? blob : blob.slice(0, blob.size, mime));
    }));
    files.forEach(({ id, ref }, i) => {
        refs[ref] = encoded[i]!;
        parents.push(id);
    });
    scope.assertCurrent('write');
    return { refs, parents, model };
}

export async function priorMediaProofs(messages: { id: string; thread_id: string; role: string; deleted?: unknown; data?: unknown }[],
    threadId: string, messageId: string, scope: WorkspaceOperationScope) {
    // Supply small proofs for previously generated outputs. The worker verifies
    // every digest against the authoritative message before reading a file.
    const prior: { message: string; call: string; result: string }[] = [];
    const blocked = new Set<MediaKind>();
    for (const row of [...messages].reverse()) {
        if (prior.length === 12) break;
        if (row.role !== 'assistant' || row.deleted || row.thread_id !== threadId || row.id === messageId) continue;
        const calls = (row.data as { tool_calls?: unknown } | null)?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (let i = calls.length - 1; i >= 0 && prior.length < 12; i--) {
            const call = calls[i] as Record<string, unknown> | null;
            if (typeof call?.id !== 'string' || !call.id || typeof call.name !== 'string') continue;
            const route = call.name === TOOL_ROUTING_TOOL && typeof call.args === 'string' ? parseToolRoutingCall(call.args) : undefined;
            const name = route?.action === 'call' ? route.name : call.name;
            const kind = mediaKindForTool(name);
            if (!kind || blocked.has(kind)) continue;
            if (call.status !== 'complete') {
                // A retrieved clip is newer than the last complete call, but
                // mutable card state cannot authorize sending it to a provider.
                if (recoveredClip(row.data, call.id)) blocked.add(kind);
                continue;
            }
            const result = typeof call.result === 'string'
                ? await readToolResultStorage(call.result, id => scope.db.kv.get(id)).catch(() => '') : '';
            if (typeof call.result === 'string' && result && result.length <= 2600 && matchesToolResultStorage(call.result, result,
                { threadId, parentAssistantId: row.id, callId: call.id })) prior.push({ message: row.id, call: call.id, result });
            // A missing newer result must never silently retarget latest to an older file.
            else blocked.add(kind);
        }
    }
    return prior;
}
