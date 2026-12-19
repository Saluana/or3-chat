import { resolveUploads, uploadPattern } from '~~/shared/chat/upload-references';
import { createHash } from 'node:crypto';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { getChatJobExecution, type BackgroundJob } from '../background-jobs/types';
import { imageMeta } from 'image-meta';
import { checkReferenceSize, type MediaModel } from '~~/shared/or-media/catalog';
import { fileCatalog, liveMetadata } from '../background-jobs/tool-files';
import { matchesToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { TOOL_ROUTING_TOOL, parseToolRoutingCall } from '~~/shared/chat/tool-routing';
import { boundedBytes, mediaType, MediaFailure, MAX_REFERENCE_BYTES } from '~~/shared/or-media/provider';
import type { MediaKind, MediaPlugin } from '~~/shared/or-media/types';
import type { DurableStep } from '../background-jobs/durable-tools';
import type { H3Event } from 'h3';

function original(value: string, workspaceId: string, kind: MediaKind) {
    const data = JSON.parse(value) as Record<string, unknown> | null;
    if (data?.workspaceId !== workspaceId || data.kind !== kind || typeof data.fileId !== 'string')
        throw new Error('Invalid media result.');
    return data.fileId;
}

function referenceHistory(job: BackgroundJob, step: DurableStep) {
    const { workspaceId } = getChatJobExecution(job)!;
    const read = (ids: string[]) => getActiveSyncGatewayAdapter()!.readChatHistory!(
        { userId: job.userId, workspaceId }, { kind: 'messages', message_ids: ids }, step.signal);
    const pages = new Map<string, ReturnType<typeof read>>();
    return (ids: string[]) => {
        const key = JSON.stringify(ids);
        const pending = pages.get(key) ?? read(ids);
        pages.set(key, pending);
        return pending;
    };
}

async function resolve(job: BackgroundJob, step: DurableStep, ref: string, kind: MediaKind, historyPage: ReturnType<typeof referenceHistory>) {
    const { workspaceId, media, history } = getChatJobExecution(job)!;
    const user = history?.userMessage;
    const hashes: unknown = typeof user?.file_hashes === 'string' ? JSON.parse(user.file_hashes) : user?.file_hashes;
    const attachments = Array.isArray(hashes) ? hashes.map(hash => 'workspace-file-' + String(hash).replace(':', '-')) : [];
    const text = (user?.data as { content?: unknown } | undefined)?.content;
    if (uploadPattern.test(ref) || ref === 'latest:upload' || (ref === 'attachment:1' && !attachments.length)) {
        // The browser supplies message IDs, never trusted file grants. Require
        // the original live user rows from this workspace and thread.
        const ids = (media?.defaults.uploads ?? []).filter(id => id !== user?.id);
        const page = ids.length ? await historyPage(ids) : undefined;
        if (page && page.status !== 'ok') return;
        const rows = ids.map(id => page?.messages?.find(row => row.id === id && row.role === 'user' &&
            row.thread_id === job.threadId && !row.deleted && !row.pending));
        const verified = rows.filter(row => !!row).map(row => ({
            id: row.id, thread_id: job.threadId, role: 'user', file_hashes: row.file_hashes,
        }));
        const labels = await resolveUploads(job.threadId, verified, Array.isArray(hashes) ? hashes : []);
        const hash = labels.get(ref);
        if (hash) return { id: 'workspace-file-' + hash.replace(':', '-'), attached: true };
        return;
    }
    if (ref.startsWith('attachment:')) return { id: attachments[Number(ref.slice(11)) - 1], attached: true };
    if (attachments.includes(ref)) return { id: ref, attached: true };
    if (typeof text === 'string' && text.match(/\bworkspace-file-(?:sha256-|md5-)?[a-f0-9]+\b/g)?.includes(ref)) return { id: ref, attached: false };
    const latest = ref === 'latest:' + kind;
    if (!(latest && kind === 'image' && step.args.imageIndex)) {
        for (const row of [...step.records()].reverse()) {
            if (row.id === step.receipt.id || !media?.bindings.some(b => b.kind === kind && row.name === b.tool.name)) continue;
            if (!row.outcome?.result) {
                if (latest) throw new Error('Previous generation did not finish.');
                continue;
            }
            const id = original(row.outcome.result, workspaceId, kind);
            if (latest || id === ref) return { id, attached: false };
        }
    }
    const proofs = media?.defaults.prior ?? [];
    if (!proofs.length) return;
    const page = await historyPage([...new Set(proofs.map(p => p.message))]);
    if (page.status !== 'ok') return;
    for (const proof of proofs) {
        const candidate = JSON.parse(proof.result) as Record<string, unknown> | null;
        if (candidate?.kind !== kind || (!latest && candidate.fileId !== ref)) continue;
        const row = page.messages?.find(r => r.id === proof.message && r.thread_id === job.threadId &&
            !r.deleted && !r.pending && r.role === 'assistant');
        const calls = (row?.data as { tool_calls?: unknown } | undefined)?.tool_calls;
        if (!Array.isArray(calls)) return;
        const call = calls.find(item => item?.id === proof.call) as Record<string, unknown> | undefined;
        if (!call) return;
        const routed = call.name === TOOL_ROUTING_TOOL && typeof call.args === 'string' ? parseToolRoutingCall(call.args) : undefined;
        const name = routed?.action === 'call' ? routed.name : call.name;
        if (!media?.bindings.some(b => b.kind === kind && b.tool.name === name) &&
            !media?.sources?.some(b => b.kind === kind && b.name === name)) return;
        if (call.status !== 'complete' || typeof call.result !== 'string' || !matchesToolResultStorage(call.result,
            proof.result, { threadId: job.threadId, parentAssistantId: proof.message, callId: proof.call })) return;
        const id = original(proof.result, workspaceId, kind);
        if (latest || id === ref) return { id, attached: false };
    }
}

export async function resolveMediaInputs(job: BackgroundJob, step: DurableStep, plugin: MediaPlugin,
    check: () => Promise<H3Event>, model: MediaModel, args: Record<string, unknown>,
    previousJob?: (hash: string) => string | undefined) {
    const requested = new Map<string, MediaKind>();
    try {
        plugin.build(args, (ref, kind) => { requested.set(ref, kind); return ''; });
    } catch (error) {
        throw new MediaFailure((error as Error).message, 400);
    }
    const { workspaceId } = getChatJobExecution(job)!;
    const refs: Record<string, string> = {};
    const parents: string[] = [];
    if (!requested.size) return { refs, parents };
    const historyPage = referenceHistory(job, step);
    const [sources, event] = await Promise.all([
        Promise.all([...requested].map(async ([ref, kind]) => {
            const resolved = await resolve(job, step, ref, kind, historyPage);
            const id = resolved?.id;
            if (typeof id !== 'string' || !/^workspace-file-sha256-[0-9a-f]{64}$/.test(id))
                throw new MediaFailure('Could not verify the ' + kind + ' in this chat. Attach the original file from Files.', 400);
            return { ref, kind, id, hash: 'sha256:' + id.slice(-64), attached: resolved?.attached };
        })),
        check(),
    ]);
    const needsCatalog = sources.some(source => !source.attached);
    const inspect = (context: H3Event) => Promise.all([
        needsCatalog ? fileCatalog(job, context, step.signal) : undefined,
        Promise.all(sources.map(source => liveMetadata(context, workspaceId, source.hash))),
    ]);
    const [entries, metadata] = await inspect(event);
    // History grants + live storage metadata are still required on a cache hit.
    // No source bytes need to cross the network for native continuation.
    if (args.action === 'extend' && sources.length === 1 && sources[0]?.kind === 'video' &&
        sources[0].ref === args.source && metadata[0]?.storageId && (sources[0].attached || entries?.get(sources[0].id))) {
        const previous = previousJob?.(sources[0].hash);
        if (previous) return { refs, parents: [sources[0].id], event, previous };
    }
    let scene: Uint8Array | undefined;
    let remaining = MAX_REFERENCE_BYTES;
    // Reserve the total budget before starting any concurrent reads.
    const inputs = sources.map((source, i) => {
        if (!source.attached && !entries?.get(source.id))
            throw new MediaFailure('Reference unavailable. Check Files and Trash.', 400);
        const meta = metadata[i];
        if (!meta?.storageId || !Number.isSafeInteger(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > remaining)
            throw new MediaFailure('Check that your references have synced and total at most 20 MiB.', 400);
        remaining -= meta.sizeBytes;
        return { ...source, meta: { ...meta, storageId: meta.storageId } };
    });
    const downloads = await Promise.all(inputs.map(async ({ hash, meta }) => {
        const storage = getActiveStorageGatewayAdapter()!;
        const read = storage.readChatAttachment ?? storage.readBackupFile;
        const input = { workspaceId, hash, storageId: meta.storageId };
        let response: Response;
        if (read) {
            response = await read.call(storage, event, input);
        } else {
            // Only use a URL issued for this exact object by the active gateway.
            const signed = await storage.presignDownload(event, input);
            if (signed.storageId !== meta.storageId || new URL(signed.url).protocol !== 'https:')
                throw new Error('Unsupported private download endpoint.');
            response = await fetch(signed.url, { headers: signed.headers, credentials: 'omit', redirect: 'error',
                signal: AbortSignal.any([step.signal, AbortSignal.timeout(60000)]) });
        }
        if (!response.ok) throw new MediaFailure('Reference unavailable. Check Files and Trash.', 400);
        const bytes = await boundedBytes(response, meta.sizeBytes);
        if (bytes.length !== meta.sizeBytes || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== hash)
            throw new Error('Reference changed.');
        return bytes;
    }));
    // Revalidate the entire set after the slowest download, including Trash.
    const verified = await check();
    const [visible, current] = await inspect(verified);
    for (const [i, { ref, id, kind, meta, attached }] of inputs.entries()) {
        if (current[i]?.storageId !== meta.storageId || (!attached && !visible?.get(id))) throw new Error('Reference changed.');
        const bytes = downloads[i]!;
        let type;
        try {
            type = mediaType(kind, bytes);
        } catch {
            throw new MediaFailure(kind === 'image' ? 'Expected a PNG, JPEG or WebP image. Use edit or extend for a source MP4.'
                : 'Expected an MP4 clip. Use firstFrame to animate an image.', 400);
        }
        if (kind === 'image' && model.parameters.input_references) {
            const { width, height } = imageMeta(bytes);
            if (!(width > 0 && height > 0)) throw new Error('Invalid image dimensions.');
            try { checkReferenceSize(model, width, height); }
            catch (error) { throw new MediaFailure((error as Error).message, 400); }
        }
        if (ref === args.appendTo && kind === 'video') scene = bytes;
        refs[ref] = 'data:' + type + ';base64,' + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
        parents.push(id);
    }
    return { refs, parents, event: verified, scene };
}
