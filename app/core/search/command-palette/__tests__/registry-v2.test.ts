import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('palette registry V2 lifecycle', () => {
    beforeEach(() => {
        vi.resetModules();
        const globals = globalThis as Record<string, unknown>;
        const unsubscribe = globals.__or3PaletteRegistryBumpUnsubscribe;
        if (typeof unsubscribe === 'function') unsubscribe();
        delete globals.__or3ContributionSurfaceSelection;
        delete globals.__or3PaletteRegistryState;
        delete globals.__or3PaletteRegistryBumpUnsubscribe;
    });

    it('recognizes the Files source filters while the V2 source is registered', async () => {
        const { initializeContributionSurfaceSelection } = await import(
            '~/composables/plugins/contribution-surface-selection'
        );
        initializeContributionSurfaceSelection(['command-palette']);
        const { getPaletteAliasMap, registerPaletteSource } = await import('../registry');
        const { createFilePaletteSource } = await import('../sources/file-source');
        const { parsePaletteQuery } = await import('../parse-query');
        const handle = registerPaletteSource(createFilePaletteSource());
        try {
            expect(parsePaletteQuery('file: notes', getPaletteAliasMap())).toMatchObject({
                kind: 'category', categoryId: 'file', term: 'notes',
            });
            expect(getPaletteAliasMap().get('files')).toBe('file');
        } finally { handle.dispose(); }
        expect(getPaletteAliasMap().has('file')).toBe(false);
    });

    it('replaces the HMR bump subscription instead of accumulating listeners', async () => {
        const { initializeContributionSurfaceSelection } = await import(
            '~/composables/plugins/contribution-surface-selection'
        );
        initializeContributionSurfaceSelection(['command-palette']);
        await import('../registry');
        const { getContributionSurfaceKernel } = await import(
            '~/composables/plugins/contribution-surface-kernel'
        );
        const kernel = getContributionSurfaceKernel('command-palette', {
            getId: () => 'unused',
        });
        const firstCount = kernel.registry.subscriberCount;

        vi.resetModules();
        await import('../registry');
        expect(kernel.registry.subscriberCount).toBe(firstCount);
    });
});
