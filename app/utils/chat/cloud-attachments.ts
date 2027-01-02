import { PROVIDER_PACKAGE_CONTRACTS } from '~~/shared/cloud/provider-compatibility';
import { maxChatReferenceBytes } from '~~/shared/chat/attachment-limits';
import { workspaceFetch } from '~/utils/remote-access';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { captureChatMediaScope } from '~/utils/chat/media-scope';
import { computeHashHex } from '~/utils/hash';
import type { OpenRouterRequestBody } from './openrouter-request';
import { attachmentIdentity, rememberedAttachment, minReferenceBytes as MIN_REFERENCE_BYTES,
    maxReferences as MAX_REFERENCES, type AttachmentIdentity } from './attachment-identity';

const MAX_REFERENCE_BYTES = maxChatReferenceBytes;

/** Resolve selected originals only on the Cloud route. Unconfirmed references must become inline bytes. */
export async function prepareCloudAttachmentReferences(body: OpenRouterRequestBody, signal?: AbortSignal,
    storage?: { enabled?: boolean; provider?: string }): Promise<OpenRouterRequestBody> {
    signal?.throwIfAborted();
    const provider = storage?.enabled && storage.provider;
    if (!body.messages.some(message => Array.isArray(message.content) && message.content.some(part =>
        part.type === 'image_url' || part.type === 'file'))) return body;
    const session = getCachedSessionContext();
    const scope = captureChatMediaScope(undefined, signal);
    scope.assertCurrent();
    const workspaceId = session?.authenticated && session.user?.id ? session.workspace?.id : undefined;
    type Candidate = AttachmentIdentity & { messageIndex: number; partIndex: number; prefix: string };
    const deferred: Candidate[] = [];
    const candidates: Candidate[] = [];
    for (const [messageIndex, message] of body.messages.entries()) {
        if (!Array.isArray(message.content)) continue;
        for (const [partIndex, part] of message.content.entries()) {
            const value = part.type === 'image_url' && typeof part.image_url === 'object' && part.image_url
                ? (part.image_url as { url?: unknown }).url
                : part.type === 'file' && typeof part.file === 'object' && part.file
                    ? (part.file as { file_data?: unknown }).file_data : undefined;
            if (typeof value !== 'string') continue;
            const known = rememberedAttachment(signal, value);
            if (known) {
                const original = value === known.hash;
                const candidate = { ...known, messageIndex, partIndex, prefix: `data:${known.mime};base64,` };
                if (original) deferred.push(candidate);
                if ((part.type === 'image_url') !== known.mime.startsWith('image/')) {
                    if (original) throw new Error('Attachment type changed during preparation.');
                    continue;
                }
                if (!workspaceId || !provider || candidates.length >= MAX_REFERENCES) continue;
                const current = attachmentIdentity(await scope.db.file_meta.get(known.hash).catch(() => undefined), known.hash, provider);
                scope.assertCurrent();
                if (current && current.size === known.size && current.storageId === known.storageId && current.mime === known.mime &&
                    (provider !== 'fs' || known.storageId === `${workspaceId}:${known.hash}`)) candidates.push(candidate);
                continue;
            }
            if (/^sha256:[a-f0-9]{64}$/.test(value)) throw new Error('Missing originating attachment scope.');
            if (!workspaceId || !provider || !PROVIDER_PACKAGE_CONTRACTS[provider]?.chatAttachments || typeof atob !== 'function') continue;
            const match = /^(data:(image\/(?:png|jpeg|webp|gif)|application\/pdf);base64,)([a-zA-Z0-9+/]+={0,2})$/.exec(value);
            if (!match || candidates.length >= MAX_REFERENCES || match[3]!.length < 4 * Math.ceil(MIN_REFERENCE_BYTES / 3) || match[3]!.length > 4 * Math.ceil(MAX_REFERENCE_BYTES / 3)) continue;
            const mime = match[2]!;
            if ((part.type === 'image_url') !== mime.startsWith('image/')) continue;
            try {
                const decoded = atob(match[3]!);
                if (decoded.length < MIN_REFERENCE_BYTES || decoded.length > MAX_REFERENCE_BYTES) continue;
                const bytes = new Uint8Array(decoded.length);
                for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
                const hash = `sha256:${await computeHashHex(new Blob([bytes]), 'sha256')}`;
                scope.assertCurrent();
                const meta = await scope.db.file_meta.get(hash);
                scope.assertCurrent();
                const identity = attachmentIdentity(meta, hash, provider);
                if (!identity || identity.size !== bytes.length || identity.mime !== mime ||
                    (provider === 'fs' && identity.storageId !== `${workspaceId}:${hash}`)) continue;
                candidates.push({ messageIndex, partIndex, ...identity, prefix: match[1]! });
            } catch (error) {
                scope.assertCurrent();
                if (signal?.aborted) throw error;
                // Unavailable local metadata or unsupported data stays inline.
            }
        }
    }
    scope.assertCurrent();
    const eligible = candidates.length && workspaceId ? await preflight(candidates, workspaceId, signal) : [];
    scope.assertCurrent();
    const confirmed = new Set(eligible.map(index => candidates[index]!));
    if (!confirmed.size && !deferred.length) return body;
    // Deferred parts have no snapshot of their bytes. Do not submit a file
    // deleted, replaced or reclassified while the capability request ran.
    if (deferred.length && provider) {
        const rows = await scope.db.file_meta.bulkGet(deferred.map(candidate => candidate.hash));
        scope.assertCurrent();
        for (const [index, candidate] of deferred.entries()) {
            const current = attachmentIdentity(rows[index], candidate.hash, provider);
            if (!current || current.storageId !== candidate.storageId || current.mime !== candidate.mime || current.size !== candidate.size)
                confirmed.delete(candidate);
        }
    }
    // Copy only the message paths being changed. Serializing the whole request
    // here would duplicate every large inline attachment before removing it.
    const copy = { ...body, messages: [...body.messages], _cloudAttachments: [] as unknown[] };
    for (const candidate of new Set([...confirmed, ...deferred])) {
        const content = copy.messages[candidate.messageIndex]?.content;
        if (!Array.isArray(content)) continue;
        const part = content[candidate.partIndex];
        if (!part) continue;
        const referenced = confirmed.has(candidate);
        const placeholder = referenced ? `or3-cloud-attachment:${copy._cloudAttachments.length}`
            : await (await import('~/core/auth/openrouter-build')).inlineCloudOriginal(candidate, candidate.messageIndex, scope, signal);
        scope.assertCurrent();
        const nextContent = [...content];
        if (part.type === 'image_url' && part.image_url && typeof part.image_url === 'object') {
            nextContent[candidate.partIndex] = { ...part, image_url: { ...part.image_url, url: placeholder } };
        } else if (part.type === 'file' && part.file && typeof part.file === 'object') {
            nextContent[candidate.partIndex] = { ...part, file: { ...part.file, file_data: placeholder } };
        } else continue;
        copy.messages[candidate.messageIndex] = { ...copy.messages[candidate.messageIndex]!, content: nextContent };
        if (referenced) copy._cloudAttachments.push({ messageIndex: candidate.messageIndex, partIndex: candidate.partIndex,
            hash: candidate.hash, storageId: candidate.storageId, prefix: candidate.prefix });
    }
    return copy._cloudAttachments.length ? copy : { ...body, messages: copy.messages };
}

async function preflight(candidates: AttachmentIdentity[], workspaceId: string, signal?: AbortSignal) {
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), 3000);
    let eligible: number[] = [];
    try {
        const response = await workspaceFetch('/api/storage/chat-attachment-capability', { method: 'POST', credentials: 'include', signal: controller.signal,
            headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: JSON.stringify({ files: candidates.map(({ hash, storageId, mime, size }) => ({ hash, storageId, mime, size })) }) });
        if (response.ok) {
            const result: unknown = await response.json();
            if (result && typeof result === 'object' && (result as { version?: unknown }).version === 1 &&
                (result as { workspaceId?: unknown }).workspaceId === workspaceId && Array.isArray((result as { eligible?: unknown }).eligible)) {
                eligible = (result as { eligible: unknown[] }).eligible.filter((index): index is number => Number.isSafeInteger(index) && typeof index === 'number' && index >= 0 && index < candidates.length);
            }
        }
    } catch (error) {
        if (signal?.aborted) throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
    return eligible;
}
