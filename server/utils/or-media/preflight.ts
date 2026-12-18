import type { H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { requireNotPaused } from '../../admin/pauses';
import { DEFAULT_STORAGE_ALLOWED_MIME_TYPES } from '~~/shared/config/constants';
import { normalizeFileMimeType } from '~~/shared/files/file-kind';
import type { MediaKind } from '~~/shared/or-media/types';

// Check predictable blocks before spending credits. The actual upload still
// enforces the live policy, size and quota once the output is known.
export async function mediaUploadBlock(event: H3Event, kind: MediaKind, format: unknown) {
    try { await requireNotPaused(event, 'uploads'); }
    catch { return 'Uploads are unavailable. Try again when Files is available. No generation was submitted.'; }
    const storage = useRuntimeConfig(event).storage;
    if (storage.allowAnyFileType === true) return;
    const types = storage.allowedMimeTypes;
    const allowed = Array.isArray(types) && types.length ? types : DEFAULT_STORAGE_ALLOWED_MIME_TYPES;
    const outputs = kind === 'video' ? ['video/mp4'] : format ? ['image/' + format] : ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.some(type => outputs.includes(normalizeFileMimeType(type.split(';')[0]))))
        return 'Files does not accept this format. No generation was submitted.';
}
