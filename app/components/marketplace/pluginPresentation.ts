// Installed packages and purchase records may only have a machine ID.
// Keep the exact ID available for support and for confirming changes.
const acronyms = new Set(['ai', 'api', 'csv', 'css', 'html', 'json', 'pdf', 'qr', 'sql', 'url', 'xml', 'yaml']);
export function pluginName(id: string): string {
    if (!id.startsWith('or3.')) return id;
    const slug = id.slice(4);
    return slug.split(/[._-]+/).filter(Boolean).map(word =>
        acronyms.has(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)
    ).join(' ') || id;
}
