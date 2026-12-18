import { mediaKindForTool } from '~~/shared/or-media/registry';
import type { MessageFileRef, ToolDefinition } from '~/utils/chat/types';
import { normalizeFileMimeType } from '~~/shared/files/file-kind';

export function mediaReferenceKind(mime: string, tools: readonly ToolDefinition[]) {
    const type = normalizeFileMimeType(mime);
    const video = tools.some(tool => mediaKindForTool(tool.function.name) === 'video');
    if (type === 'video/mp4' && video) return 'video';
    if (['image/png', 'image/jpeg', 'image/webp'].includes(type) &&
        (video || tools.some(tool => mediaKindForTool(tool.function.name) === 'image'))) return 'image';
}

// Only validate support here. The same metadata is sent regardless of enabled tools.
export function mediaAttachmentPlan(files: readonly MessageFileRef[], hashes: readonly string[],
    tools: readonly ToolDefinition[], accepts: { image: boolean; video: boolean }) {
    for (const file of files) {
        const kind = file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : null;
        if (kind && !accepts[kind] && (!hashes.includes(file.url) || mediaReferenceKind(file.type, tools) !== kind))
            return { blocked: kind };
    }
    return { blocked: undefined };
}

/** Never shift attachment positions or silently omit missing retry inputs. */
export function retryMediaFiles(hashes: readonly string[],
    metadata: readonly ({ mime_type: string; deleted: boolean } | undefined)[]) {
    if (hashes.length !== metadata.length || metadata.some(meta => !meta || meta.deleted)) return null;
    return hashes.map((url, index) => ({ url, type: metadata[index]!.mime_type }));
}
