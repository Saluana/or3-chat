import { randomUUID } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { createError } from 'h3';

type Mode = 'disabled' | 'invite_only' | 'open';
type RemoteAdmin = {
    origin: string;
    inviteOrigin?: () => string | Promise<string>;
    sharedSince: number;
    mode: Mode;
    opening?: boolean;
    saveMode?: (mode: Mode) => Promise<void>;
};
let current: (RemoteAdmin & { revision: string }) | null = null;

// Keep room for local work and SQLite journals on a shared Mac.
export function hasSharingSpace(): boolean {
    const root = process.env.OR3_STORAGE_FS_ROOT;
    if (!root) return false;
    try {
        const { bavail, bsize } = statfsSync(root);
        return bavail * bsize > 2 * 1024 ** 3;
    } catch { return false; }
}

/** Set only by the bundled supervisor. Never derive an invitation destination from a request. */
export function configureRemoteAdmin(state: RemoteAdmin | null) {
    current = null;
    if (!state || process.env.OR3_MAC_MANAGED_LOCAL !== 'true') return;
    if (!hasSharingSpace()) throw new Error('Sharing requires free space on this Mac.');
    const url = new URL(state.origin);
    if (url.protocol !== 'https:' || state.origin !== url.origin || !Number.isSafeInteger(state.sharedSince)
        || state.sharedSince <= 0 || !['disabled', 'invite_only', 'open'].includes(state.mode)) throw new Error('Invalid sharing configuration');
    current = { ...state, revision: randomUUID() };
}

export function remoteAdmin() { return current; }
export async function saveRemoteMode(mode: Mode, revision: string) {
    const before = current;
    if (!before?.saveMode || before.revision !== revision) throw createError({ statusCode: 409 });
    const next = randomUUID();
    before.revision = next;
    before.mode = 'disabled';
    before.opening = mode === 'open';
    try { await before.saveMode(mode); }
    finally { before.opening = false; }
    if (before !== current || before.revision !== next) throw createError({ statusCode: 409 });
    before.mode = mode;
    return before.revision;
}
