/** Device plugin credentials have no account namespace. Remove them before any async teardown. */
export function clearDevicePluginSecrets(): void {
    try {
        if (typeof localStorage === 'undefined') return;
        for (let index = localStorage.length - 1; index >= 0; index -= 1) {
            const key = localStorage.key(index);
            if (key && (/^or3\.plugin\..+\.secret\./u.test(key) || key.startsWith('or3.plugin.secret.'))) {
                localStorage.removeItem(key);
            }
        }
    } catch {
        // Best-effort when browser storage is unavailable.
    }
}
