import { maxChatReferenceBytes } from '~~/shared/chat/attachment-limits';
import type { FileMeta } from '~/db/schema';
import type { captureChatMediaScope } from './media-scope';

export const minReferenceBytes = 32 * 1024;
export const maxReferences = 32;
export type AttachmentStorage = { enabled?: boolean; provider?: string };
export type AttachmentIdentity = { hash: string; storageId: string; mime: string; size: number };
type Scope = ReturnType<typeof captureChatMediaScope>;

export function attachmentIdentity(meta: FileMeta | undefined, hash: string, provider: string): AttachmentIdentity | undefined {
    if (!meta || meta.deleted || meta.hash !== hash || !/^sha256:[a-f0-9]{64}$/.test(hash) ||
        meta.storage_provider_id !== provider || !meta.storage_id || meta.storage_id.length > 1024 ||
        !Number.isSafeInteger(meta.size_bytes) || meta.size_bytes < minReferenceBytes || meta.size_bytes > maxChatReferenceBytes) return;
    const mime = meta.mime_type.toLowerCase().split(';', 1)[0]?.trim() ?? '';
    if (mime === 'application/pdf' ? meta.kind !== 'pdf' : meta.kind !== 'image' || !/^image\/(png|jpeg|webp|gif)$/.test(mime)) return;
    return { hash, storageId: meta.storage_id, mime, size: meta.size_bytes };
}

// A signal belongs to one turn, including its tool rounds. Keep only content
// identities, never a grant, signed URL, credential or capability response.
type Entry = { identity: AttachmentIdentity; scope: Scope };
const turns = new WeakMap<AbortSignal, Map<string, Entry>>();
export function rememberAttachment(signal: AbortSignal, value: string, identity: AttachmentIdentity, scope: Scope): boolean {
    scope.assertCurrent();
    let entries = turns.get(signal);
    if (!entries) {
        entries = new Map();
        turns.set(signal, entries);
        signal.addEventListener('abort', () => turns.delete(signal), { once: true });
    }
    if (entries.has(value)) return true;
    if (entries.size >= maxReferences) return false;
    // Bound retained inline strings independently of the number of references.
    let chars = value.length;
    for (const key of entries.keys()) chars += key.length;
    if (chars > 24 * 1024 * 1024) return false;
    entries.set(value, { identity, scope });
    return true;
}

export function rememberedAttachment(signal: AbortSignal | undefined, value: string) {
    const entry = signal && turns.get(signal)?.get(value);
    entry?.scope.assertCurrent();
    return entry?.identity;
}

/** Usage fingerprints already normalize inline bytes to SHA-256. Substitute
 * only exact verified strings before the usage code clones and decodes them.
 * The checkpoint, provider projection and transport messages stay untouched. */
export function usageMessages(messages: import('./openrouter-request').ORMessage[], signal?: AbortSignal) {
    if (!signal || !turns.has(signal)) return messages;
    return messages.map(message => {
        if (!Array.isArray(message.content)) return message;
        const content = message.content.map(part => {
            if (part.type === 'image_url' && part.image_url && typeof part.image_url === 'object') {
                const url = (part.image_url as { url?: unknown }).url;
                const identity = typeof url === 'string' && rememberedAttachment(signal, url);
                if (identity) return { ...part, image_url: { ...part.image_url, url: identity.hash } };
            }
            if (part.type === 'file' && part.file && typeof part.file === 'object') {
                const data = (part.file as { file_data?: unknown }).file_data;
                const identity = typeof data === 'string' && rememberedAttachment(signal, data);
                if (identity) return { ...part, file: { ...part.file, file_data: identity.hash } };
            }
            return part;
        });
        return { ...message, content };
    });
}
