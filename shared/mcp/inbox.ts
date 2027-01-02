import { z } from 'zod';
import { isCloudText } from './cloud-agents';

export const attachmentIdPattern = /^([\w-]{1,128})\.([\w-]{1,128})\.(\d)$/;
export const attachmentRequest = z.strictObject({ attachmentId: z.string().regex(attachmentIdPattern) });
export const downloadInfo = z.strictObject({
    attachmentId: attachmentRequest.shape.attachmentId, name: z.string(), mimeType: z.string(),
    sizeBytes: z.number().int().positive(), downloadUrl: z.url(), expiresAt: z.iso.datetime(),
});

export const inboxMessage = z.strictObject({ requestId: z.uuid(), text: z.string().refine(isCloudText) });
export const readItem = inboxMessage.extend({
    toolsAvailable: z.literal(true).optional(),
    attachments: z.array(downloadInfo).optional(),
});
export const readResult = z.strictObject({ items: z.array(readItem).max(1) });
export const replyResult = z.strictObject({ replyId: z.uuid() });
