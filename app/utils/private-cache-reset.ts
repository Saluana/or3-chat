import { subscribeActiveWorkspaceDb } from '~/db/client';

// Logout may retain a workspace database for offline use. No retained
// database should keep a component's decoded bytes or pending reads alive.
const resets = new Set<() => void>();
let epoch = 0;
const browser = globalThis as { window?: EventTarget; document?: EventTarget & { hidden?: boolean } };

export const privateCacheEpoch = () => epoch;
export const pageIsHidden = () => browser.document?.hidden === true;

export function subscribePrivateCacheReset(reset: () => void, releaseOn?: 'pagehide' | 'hidden'): () => void {
    if (!browser.window) return () => {};
    const stop = subscribeActiveWorkspaceDb(reset);
    const hidden = () => { if (pageIsHidden()) reset(); };
    if (releaseOn) browser.window.addEventListener('pagehide', reset);
    if (releaseOn === 'hidden') browser.document?.addEventListener('visibilitychange', hidden);
    resets.add(reset);
    return () => {
        stop();
        resets.delete(reset);
        if (releaseOn) browser.window?.removeEventListener('pagehide', reset);
        if (releaseOn === 'hidden') browser.document?.removeEventListener('visibilitychange', hidden);
    };
}

export function clearPrivateCaches() {
    epoch++;
    for (const reset of resets) {
        try { reset(); } catch { /* One optional cache cannot block logout. */ }
    }
}
