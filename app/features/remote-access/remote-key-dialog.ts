import { useState } from '#imports';

// The key dialog loads asynchronously. Keep only the open request in app state.
export function useRemoteKeyDialog() {
    return useState<boolean>('remote-key-dialog', () => false);
}
