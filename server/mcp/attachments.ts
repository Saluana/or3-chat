import { unpackReply } from './reply-files';
import { attachments, fileSize, type CloudAttachment } from '../../shared/mcp/attachments';
import type { CloudTurn } from '../../shared/mcp/cloud-agents';

// The v1 store commits one opaque question per turn. Keeping the payload together
// gives files the same idempotency, ownership, retention and deletion as the message.
const prefix = '\u001eOR3-files-v1:';
export function packQuestion(text: string, files?: CloudAttachment[]) {
    return files || text.startsWith(prefix) ? prefix + JSON.stringify({ text, files }) : text;
}

export function unpackQuestion(value: string): { text: string; files?: CloudAttachment[] } {
    if (value.startsWith(prefix)) {
        try {
            const parsed = JSON.parse(value.slice(prefix.length)) as { text: unknown; files?: unknown };
            if (typeof parsed.text === 'string')
                return { text: parsed.text, files: attachments.optional().parse(parsed.files) };
        } catch { /* A pre-attachment message may start with the same characters. */ }
    }
    return { text: value };
}

// History carries only lightweight descriptors. Contents load on demand from
// the existing owner-scoped receipt, never from a public file URL.
export function presentTurn(turn: CloudTurn, showReplyFiles = true): CloudTurn {
    const { text, files } = unpackQuestion(turn.text);
    const result = { ...turn, text };
    if (files) result.attachments = files.map((file, index) => ({
        id: String(index), name: file.name, mimeType: file.mimeType, sizeBytes: fileSize(file),
    }));
    if (turn.reply) {
        const answer = unpackReply(turn.reply.text);
        result.reply = { ...turn.reply, text: answer.text };
        if (answer.files && showReplyFiles) {
            result.reply.attachments = answer.files.map(({ name, mimeType, dataBase64 }, index) => ({
                id: 'reply-' + index, name, mimeType, sizeBytes: Buffer.byteLength(dataBase64, 'base64'),
            }));
        } else if (answer.files) {
            result.reply.text = [answer.text, 'Reload OR3 to see attached files.'].filter(Boolean).join('\n\n');
        }
    }
    return result;
}
