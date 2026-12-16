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
    const data = JSON.parse(value) as Record<string, unknown>;
    if (data?.workspaceId !== workspaceId || data.kind !== kind || typeof data.fileId !== 'string')
        throw new Error('Invalid media result.');
    return data.fileId;
}

async function resolve(job: BackgroundJob, step: DurableStep, ref: string, kind: MediaKind) {
    const { workspaceId, media, history } = getChatJobExecution(job)!;
    const user = history?.userMessage;
    const hashes: unknown = typeof user?.file_hashes === 'string' ? JSON.parse(user.file_hashes) : user?.file_hashes;
    const attachments = Array.isArray(hashes) ? hashes.map(hash => 'workspace-file-' + String(hash).replace(':', '-')) : [];
    const text = (user?.data as { content?: unknown })?.content;
    if (ref.startsWith('attachment:')) return { id: attachments[Number(ref.slice(11)) - 1], attached: true };
    if (attachments.includes(ref)) return { id: ref, attached: true };
    if (typeof text === 'string' && text.match(/\bworkspace-file-(?:sha256-|md5-)?[a-f0-9]+\b/g)?.includes(ref)) return { id: ref, attached: false };
    const latest = ref === 'latest:' + kind;
    if (!(latest && kind === 'image' && step.args.imageIndex)) {
        for (const row of [...step.records()].reverse()) {
            if (row.id === step.receipt.id || row.name !== 'generate_' + kind) continue;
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
    const page = await getActiveSyncGatewayAdapter()!.readChatHistory!(
        { userId: job.userId, workspaceId }, { kind: 'messages', message_ids: [...new Set(proofs.map(p => p.message))] }, step.signal);
    if (page.status !== 'ok') return;
    for (const proof of proofs) {
        const candidate = JSON.parse(proof.result) as Record<string, unknown>;
        if (candidate?.kind !== kind || (!latest && candidate.fileId !== ref)) continue;
        const row = page.messages?.find(r => r.id === proof.message && r.thread_id === job.threadId &&
            !r.deleted && !r.pending && r.role === 'assistant');
        const calls = (row?.data as { tool_calls?: unknown })?.tool_calls;
        if (!Array.isArray(calls)) return;
        const call = calls.find(item => item?.id === proof.call) as Record<string, unknown> | undefined;
        if (!call) return;
        const routed = call.name === TOOL_ROUTING_TOOL && typeof call.args === 'string' ? parseToolRoutingCall(call.args) : undefined;
        if ((routed?.action === 'call' ? routed.name : call?.name) !== 'generate_' + kind) return;
        if (call.status !== 'complete' || typeof call.result !== 'string' || !matchesToolResultStorage(call.result,
            proof.result, { threadId: job.threadId, parentAssistantId: proof.message, callId: proof.call })) return;
        const id = original(proof.result, workspaceId, kind);
        if (latest || id === ref) return { id, attached: false };
    }
}

export async function resolveMediaInputs(job: BackgroundJob, step: DurableStep, plugin: MediaPlugin,
    check: () => Promise<H3Event>, model: MediaModel, args: Record<string, unknown>) {
    const requested = new Map<string, MediaKind>();
    try {
        plugin.build(args, (ref, kind) => { requested.set(ref, kind); return ''; });
    } catch (error) {
        throw new MediaFailure((error as Error).message, 400);
    }
    const { workspaceId } = getChatJobExecution(job)!;
    const refs: Record<string, string> = {};
    const parents: string[] = [];
    let remaining = MAX_REFERENCE_BYTES;
    const catalogIds: string[] = [];
    let entries: Map<string, boolean> | undefined;
    for (const [ref, kind] of requested) {
        const resolved = await resolve(job, step, ref, kind);
        const id = resolved?.id;
        if (typeof id !== 'string' || !/^workspace-file-sha256-[0-9a-f]{64}$/.test(id)) throw new MediaFailure('Could not verify the ' + kind + ' in this chat. Attach the original file from Files.', 400);
        const hash = 'sha256:' + id.slice(-64);
        const event = await check();
        if (!resolved?.attached) {
            entries ??= await fileCatalog(job, event, step.signal);
            if (!entries.get(id)) throw new MediaFailure('Reference unavailable. Check Files and Trash.', 400);
            catalogIds.push(id);
        }
        const meta = await liveMetadata(event, workspaceId, hash);
        if (!meta?.storageId || !Number.isSafeInteger(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > remaining)
            throw new MediaFailure('Check that your references have synced and total at most 20 MiB.', 400);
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
        const live = await liveMetadata(await check(), workspaceId, hash);
        if (bytes.length !== meta.sizeBytes || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== hash ||
            live?.storageId !== meta.storageId) throw new Error('Reference changed.');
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
        remaining -= bytes.length;
        refs[ref] = 'data:' + type + ';base64,' + Buffer.from(bytes).toString('base64');
        parents.push(id);
    }
    // An original may have moved to Trash during download.
    if (catalogIds.length) {
        const live = await fileCatalog(job, await check(), step.signal);
        if (catalogIds.some(id => !live.get(id))) throw new Error('Reference changed.');
    }
    return { refs, parents };
}
