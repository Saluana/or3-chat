/** @deprecated Added DOM nodes are themed automatically. Remove calls to this compatibility shim. */
export function useThemeClasses() {
    if (import.meta.dev) {
        console.warn(
            '[useThemeClasses] Deprecated: active theme selector classes now observe added DOM automatically.'
        );
    }
}
