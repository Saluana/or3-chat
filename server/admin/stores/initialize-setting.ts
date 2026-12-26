import type { WorkspaceSettingsStore } from './types';

/** A setup retry must preserve edits made since the first attempt. */
export async function initializeSetting(store: WorkspaceSettingsStore, workspace: string, key: string, value: string) {
    if (store.compareAndSet) {
        await store.compareAndSet(workspace, key, null, value);
    } else if (await store.get(workspace, key) === null) {
        // Older providers only support get/set. The setup lease serializes template writers.
        await store.set(workspace, key, value);
    }
}
