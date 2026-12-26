import { effectScope } from 'vue';
import { useResolvedThemeAsset } from '../useResolvedThemeAsset';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    applyThemeBackgrounds, createThemeBackgroundTokenResolver,
    invalidateBackgroundToken, revokeBackgroundBlobs,
} from '../backgrounds';
import type { ThemeBackgrounds } from '~/theme/_shared/types';
import { getFileBlob } from '~/db/files';
import { setActiveWorkspaceDb } from '~/db/client';

vi.mock('~/db/files', () => ({ getFileBlob: vi.fn() }));

describe('file-backed theme images', () => {
    const token = 'internal-file://wallpaper';
    beforeEach(() => {
        let next = 0;
        vi.stubGlobal('URL', {
            createObjectURL: vi.fn(() => `blob:image-${++next}`),
            revokeObjectURL: vi.fn(),
        });
    });
    afterEach(() => {
        revokeBackgroundBlobs();
        setActiveWorkspaceDb(null);
        vi.unstubAllGlobals();
        vi.mocked(getFileBlob).mockReset();
    });

    it('refreshes unchanged preview tokens after file invalidation', async () => {
        vi.mocked(getFileBlob).mockResolvedValue(new Blob(['image']));
        const scope = effectScope();
        const preview = scope.run(() => useResolvedThemeAsset(token))!;
        try {
            await vi.waitFor(() => expect(preview.value).toBe('blob:image-1'));
            invalidateBackgroundToken('wallpaper');
            await vi.waitFor(() => expect(preview.value).toBe('blob:image-2'));
        } finally {
            scope.stop();
        }
    });

    it('shares one revocable URL across concurrent layer and preview reads', async () => {
        vi.mocked(getFileBlob).mockResolvedValue(new Blob(['image']));
        const [layer, preview] = await Promise.all([
            createThemeBackgroundTokenResolver()(token),
            createThemeBackgroundTokenResolver()(token),
        ]);
        expect(layer).toMatch(/^blob:/);
        expect(preview).toBe(layer);
        expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
        revokeBackgroundBlobs();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(layer);
    });

    it('revokes displayed pixels and drops pending reads on an A to B to A switch', async () => {
        setActiveWorkspaceDb('theme-a');
        const resolve = createThemeBackgroundTokenResolver();
        let finish!: (blob: Blob) => void;
        vi.mocked(getFileBlob).mockResolvedValueOnce(new Blob(['first']))
            .mockReturnValueOnce(new Promise(done => { finish = done; }))
            .mockResolvedValueOnce(new Blob(['new']));
        const first = await resolve(token);
        const style = document.documentElement.style;
        style.setProperty('--app-content-bg-1', 'url(' + first + ')');
        const pending = resolve('internal-file://second');
        try {
            setActiveWorkspaceDb('theme-b');
            expect(URL.revokeObjectURL).toHaveBeenCalledWith(first);
            expect(style.getPropertyValue('--app-content-bg-1')).toBe('none');
            setActiveWorkspaceDb('theme-a');
            finish(new Blob(['stale']));
            await expect(pending).resolves.toBeNull();
            expect(await resolve(token)).not.toBe(first);
            expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
        } finally {
            style.removeProperty('--app-content-bg-1');
        }
    });

    it.each(['image', 'all'])('drops a pending read after invalidating %s without replacing its successor', async (what) => {
        let finish!: (blob: Blob) => void;
        vi.mocked(getFileBlob)
            .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
            .mockResolvedValueOnce(new Blob(['current']));
        const resolve = createThemeBackgroundTokenResolver();
        const old = resolve(token);
        if (what === 'image') invalidateBackgroundToken('wallpaper');
        else revokeBackgroundBlobs();
        const current = await resolve(token);
        expect(current).toMatch(/^blob:/);
        finish(new Blob(['old']));
        await expect(old).resolves.toBeNull();
        await expect(resolve(token)).resolves.toBe(current);
        expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    });
});

describe('Theme Backgrounds', () => {
    const mockResolveToken = async (token: string) =>
        token.startsWith('internal-file://') ? null : token;

    afterEach(() => {
        document.documentElement.style.cssText = '';
    });

    describe('applyThemeBackgrounds', () => {
        it('should apply content base layer with all properties', async () => {
            const backgrounds: ThemeBackgrounds = {
                content: {
                    base: {
                        image: '/test-bg.webp',
                        opacity: 0.5,
                        repeat: 'repeat',
                        size: '200px',
                    },
                },
            };

            await applyThemeBackgrounds(backgrounds, {
                resolveToken: mockResolveToken,
            });

            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1'))
                .toBe('url("/test-bg.webp")');
            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1-opacity'))
                .toBe('0.5');
            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1-repeat'))
                .toBe('repeat');
            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1-size'))
                .toBe('200px');
        });

        it('should apply sidebar layer', async () => {
            const backgrounds: ThemeBackgrounds = {
                sidebar: {
                    image: '/sidebar.webp',
                    opacity: 0.1,
                    repeat: 'no-repeat',
                    fit: 'cover',
                },
            };

            await applyThemeBackgrounds(backgrounds, {
                resolveToken: mockResolveToken,
            });

            expect(document.documentElement.style.getPropertyValue('--app-sidebar-bg-1'))
                .toBe('url("/sidebar.webp")');
            expect(document.documentElement.style.getPropertyValue('--app-sidebar-bg-1-opacity'))
                .toBe('0.1');
            expect(document.documentElement.style.getPropertyValue('--app-sidebar-bg-1-size'))
                .toBe('cover');
        });

        it('should clear layers when image is null', async () => {
            const backgrounds: ThemeBackgrounds = {
                content: {
                    base: {
                        image: null,
                    },
                },
            };

            await applyThemeBackgrounds(backgrounds, {
                resolveToken: mockResolveToken,
            });

            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1'))
                .toBe('none');
            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1-opacity'))
                .toBe('1');
        });

        it('should apply gradients', async () => {
            const backgrounds: ThemeBackgrounds = {
                headerGradient: {
                    image: '/gradient.webp',
                    repeat: 'repeat-x',
                },
            };

            await applyThemeBackgrounds(backgrounds, {
                resolveToken: mockResolveToken,
            });

            expect(document.documentElement.style.getPropertyValue('--app-header-gradient'))
                .toBe('url("/gradient.webp")');
        });

        it('should handle missing backgrounds gracefully', async () => {
            await applyThemeBackgrounds(undefined, {
                resolveToken: mockResolveToken,
            });

            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1'))
                .toBe('none');
            expect(document.documentElement.style.getPropertyValue('--app-content-bg-2'))
                .toBe('none');
            expect(document.documentElement.style.getPropertyValue('--app-sidebar-bg-1'))
                .toBe('none');
        });

        it('should clamp opacity to 0-1 range', async () => {
            const backgrounds: ThemeBackgrounds = {
                content: {
                    base: {
                        image: '/test.webp',
                        opacity: 1.5,
                    },
                },
            };

            await applyThemeBackgrounds(backgrounds, {
                resolveToken: mockResolveToken,
            });

            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1-opacity'))
                .toBe('1');
        });

        it('should normalize invalid repeat values to default', async () => {
            const backgrounds: ThemeBackgrounds = {
                content: {
                    base: {
                        image: '/test.webp',
                        repeat: 'invalid' as any,
                    },
                },
            };

            await applyThemeBackgrounds(backgrounds, {
                resolveToken: mockResolveToken,
            });

            expect(document.documentElement.style.getPropertyValue('--app-content-bg-1-repeat'))
                .toBe('repeat');
        });

    });
});

const identityResolver = async (token: string) => token;

describe('applyThemeBackgrounds', () => {
    it('prioritizes an explicit pixel size over inherited cover', async () => {
        await applyThemeBackgrounds({
            sidebar: { image: '/theme.png', fit: 'cover', size: '80px', repeat: 'no-repeat' },
        }, { resolveToken: identityResolver });
        expect(document.documentElement.style.getPropertyValue('--app-sidebar-bg-1-size')).toBe('80px');
    });

    beforeEach(() => {
        document.documentElement.style.cssText = '';
    });

    it('sets color variables when a layer provides a color', async () => {
        await applyThemeBackgrounds(
            {
                content: {
                    base: { color: '#123456' },
                    overlay: { color: '#654321' },
                },
                sidebar: { color: '#abcdef' },
            },
            { resolveToken: identityResolver }
        );

        expect(
            document.documentElement.style.getPropertyValue(
                '--app-content-bg-1-color'
            )
        ).toBe('#123456');
        expect(document.documentElement.style.getPropertyValue('--app-content-bg-2-color')).toBe('#654321');
        expect(
            document.documentElement.style.getPropertyValue(
                '--app-sidebar-bg-color'
            )
        ).toBe('#abcdef');
    });

    it('removes color variables when a layer omits color', async () => {
        const colors = ['--app-content-bg-1-color', '--app-content-bg-2-color', '--app-sidebar-bg-color'];
        for (const color of colors) document.documentElement.style.setProperty(color, '#ffffff');
        await applyThemeBackgrounds({ content: { base: {}, overlay: {} }, sidebar: {} }, { resolveToken: identityResolver });
        for (const color of colors) expect(document.documentElement.style.getPropertyValue(color)).toBe('');
    });
});
