import type { WorkspaceChatTabDraft } from '~/composables/core/useWorkspaceTabDrafts';

/** Decode only the raw URL fragment. Never interpret linked text as editor markup. */
export function linkedDraft(hash: string): WorkspaceChatTabDraft | undefined {
    // 2,000 UTF-16 units use at most 6,000 UTF-8 bytes or 8,000 base64url characters.
    const encoded = /^#or3-draft-([A-Za-z0-9_-]{1,8000})$/u.exec(hash)?.[1];
    if (!encoded) return;
    let text: string;
    try {
        const raw = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
        const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    } catch {
        return;
    }
    if (!text || text.length > 2000 || /[\r\n\0]/u.test(text)) return;
    return {
        version: 1, text, updatedAt: Date.now(), attachments: [], largeTextBlocks: [],
        editorJson: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
    };
}
