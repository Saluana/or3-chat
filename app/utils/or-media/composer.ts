import type { MessageFileRef, ToolDefinition } from '~/utils/chat/types';
import { normalizeFileMimeType } from '~~/shared/files/file-kind';

export function mediaReferenceKind(mime: string, tools: readonly ToolDefinition[]) {
    const type = normalizeFileMimeType(mime);
    const video = tools.some(tool => tool.function.name === 'generate_video');
    if (type === 'video/mp4' && video) return 'video';
    if (['image/png', 'image/jpeg', 'image/webp'].includes(type) &&
        (video || tools.some(tool => tool.function.name === 'generate_image'))) return 'image';
}

/** Both tool runners index the originating message's persisted hashes, including
 * non-media files and carried assistant files. Never put these hints in a draft. */
export function mediaAttachmentPlan(files: readonly MessageFileRef[], hashes: readonly string[],
    tools: readonly ToolDefinition[], accepts: { image: boolean; video: boolean }) {
    const references = new Map<number, string>();
    for (const file of files) {
        const kind = file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : null;
        if (!kind) continue;
        const index = hashes.indexOf(file.url);
        if (index < 0 || mediaReferenceKind(file.type, tools) !== kind) {
            if (!accepts[kind]) return { blocked: kind };
            continue;
        }
        references.set(index, kind + ' attachment:' + (index + 1));
    }
    return { hint: references.size ? '[Media tool references for this message: ' + [...references.values()].join(', ') + ']' : undefined };
}

/** Never shift attachment positions or silently omit missing retry inputs. */
export function retryMediaFiles(hashes: readonly string[],
    metadata: readonly ({ mime_type: string; deleted: boolean } | undefined)[]) {
    if (hashes.length !== metadata.length || metadata.some(meta => !meta || meta.deleted)) return null;
    return hashes.map((url, index) => ({ url, type: metadata[index]!.mime_type }));
}
