import { validReplyName } from '../../packages/agent-connector/src/contracts/reply-files';
import { z } from 'zod';

export const MAX_FILES = 4;
export const MAX_TEXT_BYTES = 32 * 1024;
export const MAX_DOWNLOAD_BYTES = 512 * 1024;
export const MAX_IMAGE_BYTES = MAX_DOWNLOAD_BYTES;
const name = z.string().trim().min(1).max(200).refine(value => !/[\p{Cc}/\\]/u.test(value));
const mimeType = z.enum(['image/jpeg', 'image/png', 'text/plain']);
export const attachmentInfo = z.strictObject({
    id: z.string(), name, mimeType, sizeBytes: z.number().int().positive(),
});
export type AttachmentInfo = z.infer<typeof attachmentInfo>;
export const attachment = z.strictObject({
    name, mimeType, data: z.string().min(1).max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4),
}).refine(file => {
    if (file.mimeType === 'text/plain')
        return !!file.data.trim() && !/[\p{Cc}]/u.test(file.data.replace(/[\r\n\t]/g, ''));
    return (file.mimeType === 'image/jpeg' ? file.data.startsWith('/9j/') : file.data.startsWith('iVBORw0KGgo'))
        && file.data.length % 4 === 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(file.data);
});
export type CloudAttachment = z.infer<typeof attachment>;
export function fileSize(file: CloudAttachment) {
    return file.mimeType === 'text/plain' ? new TextEncoder().encode(file.data).length :
        file.data.length / 4 * 3 - (file.data.endsWith('==') ? 2 : file.data.endsWith('=') ? 1 : 0);
}
// Keep small documents whole in the MCP response. The remaining files share
// the existing image budget so stored questions stay bounded.
export function attachmentDelivery(files: CloudAttachment[]) {
    let remaining = MAX_TEXT_BYTES;
    return files.map(file => {
        const size = fileSize(file);
        const inlineText = file.mimeType === 'text/plain' && size <= remaining;
        if (inlineText) remaining -= size;
        return { file, inlineText, size };
    });
}
export const attachments = z.array(attachment).min(1).max(MAX_FILES).refine(files =>
    attachmentDelivery(files).reduce((sum, entry) => entry.inlineText ? sum : sum + entry.size, 0) <= MAX_DOWNLOAD_BYTES);

// Agent replies are independent of the user's image and extracted-text budget.
// Binary files always travel as base64, even when they contain a text document.
export const MAX_REPLY_BYTES = 2 * 1024 * 1024;
export const replyFile = z.strictObject({
    name: name.refine(validReplyName, 'Use a filename without a path or special characters.'),
    mimeType: z.string().min(1).max(160),
    dataBase64: z.string().min(4).max(Math.ceil(MAX_REPLY_BYTES / 3) * 4),
});
export type ReplyFile = z.infer<typeof replyFile>;
export const replyInfo = attachmentInfo.extend({
    id: z.string().regex(/^reply-\d+$/),
    name: replyFile.shape.name, mimeType: replyFile.shape.mimeType,
});
