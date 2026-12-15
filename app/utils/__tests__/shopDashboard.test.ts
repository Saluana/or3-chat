import { describe, expect, it } from 'vitest';
import { catalogView, customerDestination, showCatalogItem } from '../shopDashboard';

describe('Shop dashboard destinations', () => {
    const ids = ['settings', 'marketplace', 'library'];
    it('hides admin entries during the check and for customers, including workspace owners', () => {
        for (const view of [catalogView(true, false, true), catalogView(true, true, false)]) {
            expect(ids.filter(id => showCatalogItem(id, view))).toEqual(['settings']);
        }
    });
    it('keeps Marketplace for site admins and leaves standalone items alone', () => {
        expect(ids.filter(id => showCatalogItem(id, catalogView(true, true, true)))).toEqual(ids.slice(0, 2));
        expect(catalogView(false, false, false)).toBe('standalone');
        expect(showCatalogItem('library', 'standalone')).toBe(true);
    });
    it('maps old customer links without redirecting unrelated dashboard pages', () => {
        expect(customerDestination('marketplace', 'discover')).toBe('shop');
        for (const page of ['updates', 'installed', 'library', 'configure']) {
            expect(customerDestination('marketplace', page)).toBe('library');
        }
        expect(customerDestination('library', null)).toBe('library');
        expect(customerDestination('settings', 'library')).toBeNull();
    });
});
