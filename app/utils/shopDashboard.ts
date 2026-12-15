// Presentation only. The server authorizes every site action independently.
export type CatalogView = 'checking' | 'customer' | 'admin' | 'standalone';

export function catalogView(serverAuthEnabled: boolean, checked: boolean, siteAdmin: boolean): CatalogView {
    if (!serverAuthEnabled) return 'standalone';
    if (!checked) return 'checking';
    return siteAdmin ? 'admin' : 'customer';
}

export function customerDestination(plugin: string | null, page: string | null) {
    if (plugin === 'library') return 'library';
    if (plugin !== 'marketplace') return null;
    return !page || page === 'discover' ? 'shop' : 'library';
}

export function showCatalogItem(id: string, view: CatalogView) {
    if (id === 'library') return view === 'standalone';
    if (id === 'marketplace') return view === 'admin' || view === 'standalone';
    return true;
}
