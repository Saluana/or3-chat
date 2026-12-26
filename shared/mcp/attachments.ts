import { z } from 'zod';

export const MAX_FILES = 4;
export const MAX_TEXT_BYTES = 32 * 1024;
export const MAX_IMAGE_BYTES = 512 * 1024;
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
export const attachments = z.array(attachment).min(1).max(MAX_FILES).refine(files => {
    let images = 0, text = 0;
    for (const file of files) {
        if (file.mimeType === 'text/plain') text += fileSize(file);
        else images += fileSize(file);
    }
    return images <= MAX_IMAGE_BYTES && text <= MAX_TEXT_BYTES;
});
