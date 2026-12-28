/** Keep search text in the browser fragment. A link only selects a view, never a grant. */
export function toolFilters(hash: string) {
    if (!hash.startsWith('#or3-tools=')) return;
    const params = new URLSearchParams(hash.slice(1));
    const id = params.get('or3-tools');
    if (!id) return;
    return { id, query: params.get('q') ?? '', enabledOnly: params.get('enabled') === '1' };
}

export function replaceToolFilters(id: string, query = '', enabledOnly = false) {
    const url = new URL(location.href);
    if (url.hash && toolFilters(url.hash)?.id !== id) return;
    const params = new URLSearchParams({ 'or3-tools': id });
    if (query) params.set('q', query);
    if (enabledOnly) params.set('enabled', '1');
    url.hash = query || enabledOnly ? params.toString() : '';
    if (url.href !== location.href) history.replaceState(history.state, '', url);
}
