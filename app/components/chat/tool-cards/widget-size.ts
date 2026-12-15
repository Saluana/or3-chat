// Only geometry is retained. The key includes the workspace generation,
// thread, message and call. A different pane width must be measured again.
const heights = new Map<string, { width: number; height: number }>();

export function rememberHeight(key: string, width: number, height: number) {
    if (!width || !height) return;
    heights.delete(key);
    if (heights.size >= 256) heights.delete(heights.keys().next().value!);
    heights.set(key, { width, height });
}

export function previousHeight(key: string, width: number) {
    const saved = heights.get(key);
    return saved && saved.width === width ? saved.height : undefined;
}
