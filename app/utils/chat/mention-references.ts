export interface MentionItem {
    id: string;
    source: 'document' | 'chat' | 'file';
    label: string;
    subtitle?: string;
    score?: number;
    imageHash?: string;
    imageSizeBytes?: number;
}

/** Extract valid identities from saved editor JSON, once per source and ID. */
export function collectMentions(doc: unknown): MentionItem[] {
    const mentions: MentionItem[] = [];
    const seen = new Set<string>();
    function walk(value: unknown) {
        if (!value || typeof value !== 'object') return;
        const node = value as { type?: unknown; attrs?: Partial<MentionItem>; content?: unknown };
        const attrs = node.attrs;
        if (node.type === 'mention' && attrs && typeof attrs.id === 'string' && attrs.id
            && (attrs.source === 'document' || attrs.source === 'chat' || attrs.source === 'file')) {
            const key = `${attrs.source}:${attrs.id}`;
            if (!seen.has(key)) {
                seen.add(key);
                mentions.push({ id: attrs.id, source: attrs.source, label: typeof attrs.label === 'string' ? attrs.label : '' });
            }
        }
        if (Array.isArray(node.content)) node.content.forEach(walk);
    }
    walk(doc);
    return mentions;
}
