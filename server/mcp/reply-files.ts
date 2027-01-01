import { z } from 'zod';
import { replyMime } from '../../packages/agent-connector/src/contracts/reply-files';
import { MAX_FILES, MAX_REPLY_BYTES, replyFile, type ReplyFile } from '../../shared/mcp/attachments';

const input = z.strictObject({
    name: replyFile.shape.name,
    mimeType: replyFile.shape.mimeType.optional(),
    text: z.string().min(1).max(MAX_REPLY_BYTES).optional(),
    dataBase64: replyFile.shape.dataBase64.optional(),
});
export const replyFiles = z.array(input).min(1).max(MAX_FILES).superRefine((files, ctx) => {
    let total = 0;
    for (const [index, file] of files.entries()) {
        if ((file.text === undefined) === (file.dataBase64 === undefined)) {
            ctx.addIssue({ code: 'custom', path: [index], message: 'Provide either text or dataBase64.' });
            continue;
        }
        if (file.dataBase64 !== undefined) {
            const bytes = Buffer.from(file.dataBase64, 'base64');
            if (bytes.toString('base64') !== file.dataBase64)
                ctx.addIssue({ code: 'custom', path: [index], message: 'Use standard padded base64 without a data URL prefix.' });
            total += bytes.length;
        } else total += Buffer.byteLength(file.text!);
    }
    if (total > MAX_REPLY_BYTES)
        ctx.addIssue({ code: 'custom', message: 'Send up to 2 MB of files per reply.' });
});

// Commit the exact same value on retries. The inbox store owns the entire
// answer, including expiry, deletion and the one-answer-per-request check.
const prefix = '\u001eOR3-reply-files-v1:';
export function packReply(text: string, attachments?: z.infer<typeof replyFiles>) {
    if (!attachments && !text.startsWith(prefix)) return text;
    const files = attachments?.map(file => ({
        name: file.name, mimeType: replyMime(file.name, file.mimeType),
        dataBase64: file.dataBase64 ?? Buffer.from(file.text!).toString('base64'),
    }));
    return prefix + JSON.stringify({ text, files });
}

const stored = z.strictObject({
    text: z.string(), files: z.array(replyFile).min(1).max(MAX_FILES).optional(),
});
export function unpackReply(value: string): { text: string; files?: ReplyFile[] } {
    if (!value.startsWith(prefix)) return { text: value };
    try {
        return stored.parse(JSON.parse(value.slice(prefix.length)));
    } catch {
        // Preserve legacy literal text, but never put a damaged large payload into Markdown.
        if (value.length > 16384) throw Error('unavailable');
        return { text: value };
    }
}
