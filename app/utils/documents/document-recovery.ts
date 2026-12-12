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
