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
export function presentTurn(turn: CloudTurn): CloudTurn {
    const { text, files } = unpackQuestion(turn.text);
    if (!files) return { ...turn, text };
    return { ...turn, text, attachments: files.map((file, index) => ({
        id: String(index), name: file.name, mimeType: file.mimeType, sizeBytes: fileSize(file),
    })) };
}
