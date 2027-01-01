import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';

export function documentRecoveryScope(dbName: string) {
    return JSON.stringify([getLocalWorkspaceSession()?.user?.id ?? 'local', dbName]);
}

// Bound individual entries without evicting another document's unsaved work.
const maxLength = 1_000_000;

export function readDocumentDraft(key: string): unknown {
    try {
        const raw = localStorage.getItem(key);
        if (raw && raw.length <= maxLength) return JSON.parse(raw);
    } catch { /* Storage can be disabled or contain invalid JSON. */ }
}

export function writeDocumentDraft(key: string, draft: unknown, ownsPrevious: (stored: unknown) => boolean): boolean {
    // A quota failure or late acknowledgement must not erase another tab's draft.
    function removePrevious() {
        if (ownsPrevious(readDocumentDraft(key))) localStorage.removeItem(key);
    }
    try {
        if (draft === undefined) {
            removePrevious();
            return true;
        }
        const raw = JSON.stringify(draft);
        if (raw.length > maxLength) {
            // Do not leave an older, smaller recovery snapshot behind to masquerade as current.
            removePrevious();
            return false;
        }
        localStorage.setItem(key, raw);
        return true;
    } catch {
        try {
            removePrevious();
        } catch { /* ignore secondary removal failure */ }
        /* Keep the live buffer and unload protection on quota failures. */
        return false;
    }
}

export function documentDraftKey(scope: string, id: string, writer: string) {
    return `or3:document:v1:${scope}:writer:${JSON.stringify(id)}:${writer}`;
}

export function documentDraftKeys(scope: string, id: string): string[] {
    const prefix = documentDraftKey(scope, id, '');
    const keys: string[] = [];
    try {
        for (let index = 0; index < localStorage.length; index++) {
            const key = localStorage.key(index);
            if (key?.startsWith(prefix)) keys.push(key);
        }
    } catch { /* Disabled storage is handled by the live buffer. */ }
    return [...keys.sort(), `or3:document:v1:${scope}:${id}`];
}

/** Keep unresolved drafts intact if a partial acknowledgement cannot be stored. */
export function acknowledgeDocumentDraft(key: string, snapshot: string, remaining: unknown): boolean {
    try {
        // JSON.stringify returns undefined when no draft remains.
        const raw = remaining === undefined ? undefined : JSON.stringify(remaining);
        if (raw && raw.length > maxLength) return false;
        if (JSON.stringify(readDocumentDraft(key)) !== snapshot) return false;
        if (raw === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, raw);
        return true;
    } catch { return false; }
}

function draftKeyMatchesDb(key: string, dbName?: string): boolean {
    if (!key.startsWith('or3:document:v1:')) return false;
    if (dbName === undefined) return true;
    const rest = key.slice('or3:document:v1:'.length);
    if (!rest.startsWith('[')) return false;
    let inString = false;
    let escaped = false;
    for (let i = 1; i < rest.length; i++) {
        const ch = rest[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
        } else if (ch === '"') {
            inString = true;
        } else if (ch === ']') {
            if (rest[i + 1] !== ':') return false;
            try {
                const parsed: unknown = JSON.parse(rest.slice(0, i + 1));
                return Array.isArray(parsed) && parsed.length === 2 && parsed[1] === dbName;
            } catch {
                return false;
            }
        }
    }
    return false;
}

/** Include writer journals and legacy entries across all principals sharing this database. */
export function listDocumentDraftFileHashes(dbName?: string): Set<string> {
    const hashes = new Set<string>();
    function collect(value: unknown) {
        if (!value || typeof value !== 'object') return;
        const draft = value as {
            content?: unknown;
            title?: unknown;
            baseline?: { content?: unknown };
            provisionalRefs?: Record<string, unknown>;
        };
        for (const hash of Object.keys(draft.provisionalRefs ?? {})) hashes.add(hash);
        // A title-only edit recovers its body from the baseline, even if
        // another pane has since removed those images from the saved row.
        // Explicit null content, in contrast, is a staged clear.
        const nodes = [draft.content === undefined && typeof draft.title === 'string'
            ? draft.baseline?.content : draft.content];
        while (nodes.length) {
            const node = nodes.pop() as { type?: string; attrs?: { hash?: unknown }; content?: unknown } | undefined;
            if ((node?.type === 'or3Image' || node?.type === 'image') && typeof node.attrs?.hash === 'string')
                hashes.add(node.attrs.hash);
            if (Array.isArray(node?.content)) for (const child of node.content) nodes.push(child);
        }
    }
    try {
        for (let index = 0; index < localStorage.length; index++) {
            const key = localStorage.key(index);
            if (!key || !draftKeyMatchesDb(key, dbName)) continue;
            const draft = readDocumentDraft(key) as { conflicts?: unknown } | undefined;
            collect(draft);
            if (Array.isArray(draft?.conflicts))
                for (const entry of draft.conflicts) if (Array.isArray(entry)) collect(entry[1]);
        }
    } catch { /* Storage may be disabled. */ }
    return hashes;
}
