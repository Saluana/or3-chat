import { promptJsonToString } from '~/utils/chat/prompt-utils';
import { deriveMessageContent } from '~/utils/chat/messages';
import { isInternalPostType } from '~~/shared/posts/visibility';

/**
 * Convert TipTap JSON (object or string) into plain text.
 * Invalid JSON falls back to the raw string.
 */
export function tiptapToPlainText(content: unknown): string {
    if (content == null) return '';
    if (typeof content === 'string') {
        const trimmed = content.trim();
        if (!trimmed) return '';
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed) as unknown;
                const text = promptJsonToString(
                    parsed as Parameters<typeof promptJsonToString>[0]
                );
                // A valid editor document can have no searchable text. Keep
                // its serialized nodes out of the result and preview.
                if (parsed && typeof parsed === 'object' && 'type' in parsed && parsed.type === 'doc' &&
                    (!('content' in parsed) || Array.isArray(parsed.content))) return text;
                return text || trimmed;
            } catch {
                return content;
            }
        }
        return content;
    }
    if (typeof content === 'object') {
        try {
            return (
                promptJsonToString(
                    content as Parameters<typeof promptJsonToString>[0]
                ) || ''
            );
        } catch {
            return '';
        }
    }
    return String(content);
}

/**
 * Normalize chat message content for indexing.
 */
export function normalizeMessageContent(msg: {
    content?: unknown;
    data?: unknown;
}): string {
    return deriveMessageContent(
        msg as Parameters<typeof deriveMessageContent>[0]
    );
}

/**
 * Convert whitelisted scalar metadata into short keyword strings.
 */
export function normalizeScalarMetadata(
    meta: unknown,
    metaKeys: readonly string[] | undefined
): string[] {
    return Object.entries(pickScalarMetadata(meta, metaKeys)).map(
        ([key, value]) => `${key}:${String(value)}`
    );
}

/** Preserve the original scalar types for preview metadata. */
export function pickScalarMetadata(
    meta: unknown,
    metaKeys: readonly string[] | undefined
): Record<string, string | number | boolean | null> {
    if (!metaKeys?.length || meta == null) return {};
    const obj = metadataObject(meta);
    if (!obj) return {};

    const values: Record<string, string | number | boolean | null> = {};
    for (const key of metaKeys) {
        const value = getPath(obj, key);
        if (value === null) {
            values[key] = null;
            continue;
        }
        if (
            typeof value === 'string' ||
            typeof value === 'number' ||
            typeof value === 'boolean'
        ) {
            values[key] = value;
        }
    }
    return values;
}

export function isIndexablePostType(postType: string): boolean {
    return Boolean(postType) && !isInternalPostType(postType);
}

function metadataObject(meta: unknown): Record<string, unknown> | null {
    let value = meta;
    if (typeof value === 'string') {
        try { value = JSON.parse(value) as unknown; }
        catch { return null; }
    }
    if (!value || typeof value !== 'object') return null;
    // PostSchema also accepts a key/value pair or a list of pairs. The posts
    // writer can serialize either representation before it reaches search.
    if (Array.isArray(value)) {
        const entries: Array<[string, unknown]> = [];
        for (const entry of value as unknown[]) {
            if (entry && typeof entry === 'object' && 'key' in entry &&
                typeof entry.key === 'string' && 'value' in entry) {
                entries.push([entry.key, entry.value]);
            }
        }
        // Keep indexed paths such as "0.value" available to existing definitions.
        return { ...value, ...Object.fromEntries(entries) };
    }
    if ('key' in value && typeof value.key === 'string' && 'value' in value &&
        Object.keys(value).length === 2) {
        // A plugin can also explicitly select the original key and value fields.
        return { ...value, [value.key]: value.value };
    }
    return value as Record<string, unknown>;
}

function getPath(obj: Record<string, unknown>, path: string): unknown {
    if (Object.hasOwn(obj, path) || !path.includes('.')) return obj[path];
    const parts = path.split('.');
    let current: unknown = obj;
    for (const part of parts) {
        if (!current || typeof current !== 'object') return undefined;
        current = (current as Record<string, unknown>)[part];
    }
    return current;
}
