/** Normalize dotted and nested icon tokens before bundling or compiling. */
export function flattenThemeIcons(raw: Record<string, unknown>): Record<string, string> {
    const icons = Object.create(null) as Record<string, string>;
    function visit(map: Record<string, unknown>, prefix: string) {
        for (const [key, value] of Object.entries(map)) {
            const token = prefix + key;
            if (typeof value === 'string') icons[token] = value;
            else if (value && typeof value === 'object') {
                visit(value as Record<string, unknown>, token + '.');
            }
        }
    }
    visit(raw, '');
    return icons;
}
