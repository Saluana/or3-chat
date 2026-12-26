import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { UserThemeOverrides } from '../user-overrides-types';

// Mock dependencies - must be defined before imports
vi.mock('../backgrounds', () => ({
    backgroundInvalidationRevision: { value: 0 },
    applyThemeBackgrounds: vi.fn().mockResolvedValue(undefined),
    createThemeBackgroundTokenResolver: vi.fn(() => vi.fn()),
}));

// Now we can safely import
const { applyMergedTheme, __resetMergedThemeApplicationState } = await import(
    '../apply-merged-theme'
);
const { applyThemeBackgrounds, backgroundInvalidationRevision, createThemeBackgroundTokenResolver } = await import('../backgrounds');
const resolveToken = vi.mocked(createThemeBackgroundTokenResolver).mock.results[0]!.value as ReturnType<typeof vi.fn>;

const mockLoadTheme = vi.fn();

// Mock Nuxt app and theme plugin
const mockThemePlugin = {
    activeTheme: { value: 'retro' },
    loadTheme: mockLoadTheme,
};

describe('applyMergedTheme', () => {
    beforeEach(() => {
        __resetMergedThemeApplicationState();
        // Setup DOM
        document.documentElement.style.cssText = '';

        // Mock global nuxtApp
        (globalThis as any).useNuxtApp = () => ({
            $theme: mockThemePlugin,
        });

        // Reset mocks
        vi.clearAllMocks();

        // Default theme mock
        mockLoadTheme.mockResolvedValue({
            name: 'retro',
            backgrounds: {
                content: {
                    base: {
                        image: '/base.png',
                        opacity: 0.2,
                        color: '#ffffff',
                    },
                    overlay: {
                        image: '/overlay.png',
                        opacity: 0.1,
                        color: '#f5f5f5',
                    },
                },
                sidebar: {
                    color: '#fafafa',
                },
            },
        });
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it('restores light inline colors while a cancelled dark background is pending', async () => {
        const light = { colors: { enabled: true, primary: '#abcdef' } };
        await applyMergedTheme('light', light, mockThemePlugin as any);
        let valid = true;
        const pending = Promise.withResolvers<string>();
        resolveToken.mockReturnValueOnce(pending.promise);
        const dark = applyMergedTheme('dark', {
            colors: { enabled: true, primary: '#012345' },
            backgrounds: { enabled: true, sidebar: { url: 'internal-file://pending' } },
        }, mockThemePlugin as any, () => valid);
        await vi.waitFor(() => expect(resolveToken).toHaveBeenCalledWith('internal-file://pending'));
        valid = false;
        await applyMergedTheme('light', light, mockThemePlugin as any);
        pending.resolve('blob:delayed');
        await dark;
        expect(document.documentElement.style.getPropertyValue('--md-primary')).toBe('#abcdef');
    });

    it('uses inherited layers and gradients when disabled and restores explicit size after invalidation', async () => {
        mockLoadTheme.mockResolvedValue({ backgrounds: { sidebar: { image: '/theme.png', fit: 'cover' } } });
        const backgrounds = {
            enabled: true, sidebar: { url: '/custom.png', fit: false, sizePx: 80 },
            headerGradient: { enabled: false }, bottomNavGradient: { enabled: true },
        };
        const apply = () => applyMergedTheme('light', { backgrounds }, mockThemePlugin as any);
        await apply();
        const calls = vi.mocked(applyThemeBackgrounds).mock.calls;
        expect(calls.at(-1)![0]?.sidebar).toMatchObject({ image: '/custom.png', size: '80px', fit: undefined });
        backgroundInvalidationRevision.value++;
        await apply();
        expect(calls).toHaveLength(2);
        backgrounds.enabled = false;
        await apply();
        expect(calls.at(-1)![0]?.sidebar).toEqual({ image: '/theme.png', fit: 'cover' });
        for (const key of ['header', 'bottomnav']) {
            expect(document.documentElement.style.getPropertyValue(`--app-${key}-gradient-display`)).toBe('');
        }
        expect(backgrounds.sidebar.url).toBe('/custom.png');
    });

    it('dims and restores the same background on a contrast-only transition', async () => {
        const apply = () => applyMergedTheme('light', {
            ui: { reducePatternsInHighContrast: true },
        }, mockThemePlugin as any);
        const root = document.documentElement;
        const initial = root.className;
        try {
            for (const [className, opacity] of [['light-high-contrast', 0.04], ['light', 0.2]] as const) {
                root.className = className;
                await apply();
                const layers = vi.mocked(applyThemeBackgrounds).mock.calls.at(-1)![0];
                expect(layers?.content?.base?.opacity).toBe(opacity);
            }
        } finally {
            root.className = initial;
        }
    });

    it('should apply typography overrides to CSS variables', async () => {
        const overrides: UserThemeOverrides = {
            typography: {
                baseFontPx: 18,
                useSystemFont: true,
            },
            colors: { enabled: false },
            backgrounds: { enabled: false },
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--app-font-size-root')).toBe('18px');
        expect(style.getPropertyValue('--app-font-sans-current')).toContain(
            'ui-sans-serif'
        );
    });

    it('applies body and heading font choices independently', async () => {
        const overrides: UserThemeOverrides = {
            typography: {
                bodyFont: 'ibm-plex-sans',
                headingFont: 'press-start-2p',
            },
            colors: { enabled: false },
            backgrounds: { enabled: false },
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--app-font-sans-current')).toContain(
            'IBM Plex Sans'
        );
        expect(style.getPropertyValue('--app-font-heading-current')).toContain(
            'Press Start 2P'
        );
    });

    it('falls back to theme fonts for an unknown persisted font choice', async () => {
        const overrides = {
            typography: {
                bodyFont: 'font-that-is-not-installed',
                headingFont: 'also-not-installed',
            },
            colors: { enabled: false },
            backgrounds: { enabled: false },
            ui: {},
        } as unknown as UserThemeOverrides;

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--app-font-sans-current')).toBe(
            'var(--font-sans)'
        );
        expect(style.getPropertyValue('--app-font-heading-current')).toBe(
            'var(--font-heading)'
        );
    });

    it('applies and removes tiered shape overrides', async () => {
        const style = document.documentElement.style;

        await applyMergedTheme(
            'light',
            {
                shape: {
                    enabled: true,
                    borderWidthSubtlePx: 0.5,
                    borderWidthPx: 2.5,
                    borderWidthStrongPx: 4,
                    borderRadiusSmallPx: 4,
                    borderRadiusPx: 18,
                    borderRadiusLargePx: 28,
                },
                colors: { enabled: false },
                backgrounds: { enabled: false },
                typography: {},
                ui: {},
            },
            mockThemePlugin as any
        );

        expect(style.getPropertyValue('--md-border-width-subtle')).toBe('0.5px');
        expect(style.getPropertyValue('--md-border-width')).toBe('2.5px');
        expect(style.getPropertyValue('--md-border-width-strong')).toBe('4px');
        expect(style.getPropertyValue('--md-border-radius-small')).toBe('4px');
        expect(style.getPropertyValue('--md-border-radius')).toBe('18px');
        expect(style.getPropertyValue('--md-border-radius-large')).toBe('28px');

        await applyMergedTheme(
            'light',
            {
                shape: { enabled: false },
                colors: { enabled: false },
                backgrounds: { enabled: false },
                typography: {},
                ui: {},
            },
            mockThemePlugin as any
        );

        expect(style.getPropertyValue('--md-border-width')).toBe('');
        expect(style.getPropertyValue('--md-border-radius')).toBe('');
        expect(style.getPropertyValue('--md-border-width-subtle')).toBe('');
        expect(style.getPropertyValue('--md-border-width-strong')).toBe('');
        expect(style.getPropertyValue('--md-border-radius-small')).toBe('');
        expect(style.getPropertyValue('--md-border-radius-large')).toBe('');
    });

    it('keeps legacy middle shape overrides compatible', async () => {
        await applyMergedTheme(
            'light',
            {
                shape: {
                    enabled: true,
                    borderWidthPx: 3,
                    borderRadiusPx: 12,
                },
                colors: { enabled: false },
                backgrounds: { enabled: false },
                typography: {},
                ui: {},
            },
            mockThemePlugin as any
        );

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--md-border-width')).toBe('3px');
        expect(style.getPropertyValue('--md-border-radius')).toBe('12px');
        expect(style.getPropertyValue('--md-border-width-subtle')).toBe('');
        expect(style.getPropertyValue('--md-border-width-strong')).toBe('');
        expect(style.getPropertyValue('--md-border-radius-small')).toBe('');
        expect(style.getPropertyValue('--md-border-radius-large')).toBe('');
    });

    it('applies and removes owned density and elevation preset variables', async () => {
        const style = document.documentElement.style;

        await applyMergedTheme(
            'light',
            {
                density: { enabled: true, preset: 'spacious' },
                elevation: { enabled: true, preset: 'flat' },
                colors: { enabled: false },
                backgrounds: { enabled: false },
                typography: {},
                ui: {},
            },
            mockThemePlugin as any
        );

        expect(style.getPropertyValue('--app-control-height-small')).toBe('36px');
        expect(style.getPropertyValue('--app-control-height-medium')).toBe('44px');
        expect(style.getPropertyValue('--app-control-height-large')).toBe('52px');
        expect(style.getPropertyValue('--app-elevation-low')).toBe('none');
        expect(style.getPropertyValue('--app-elevation-high')).toBe('none');
        expect(document.documentElement.dataset.density).toBe('spacious');
        expect(document.documentElement.dataset.elevation).toBe('flat');

        await applyMergedTheme(
            'light',
            {
                density: { enabled: false, preset: 'spacious' },
                elevation: { enabled: true, preset: 'theme' },
                colors: { enabled: false },
                backgrounds: { enabled: false },
                typography: {},
                ui: {},
            },
            mockThemePlugin as any
        );

        expect(style.getPropertyValue('--app-control-height-small')).toBe('');
        expect(style.getPropertyValue('--app-control-height-medium')).toBe('');
        expect(style.getPropertyValue('--app-elevation-low')).toBe('');
        expect(style.getPropertyValue('--app-elevation-high')).toBe('');
        expect(document.documentElement.dataset.density).toBeUndefined();
        expect(document.documentElement.dataset.elevation).toBeUndefined();
    });

    it('should apply color palette overrides when enabled', async () => {
        const overrides: UserThemeOverrides = {
            colors: {
                enabled: true,
                primary: '#ff0000',
                secondary: '#00ff00',
            },
            backgrounds: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--md-primary')).toBe('#ff0000');
        expect(style.getPropertyValue('--md-secondary')).toBe('#00ff00');
    });

    it('applies interaction, border, and semantic compatibility variables', async () => {
        const overrides: UserThemeOverrides = {
            colors: {
                enabled: true,
                borderColor: '#111111',
                surfaceHover: '#222222',
                surfaceActive: '#333333',
                success: '#44aa66',
                warning: '#cc8800',
            },
            backgrounds: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--md-border-color')).toBe('#111111');
        expect(style.getPropertyValue('--md-surface-hover')).toBe('#222222');
        expect(style.getPropertyValue('--md-surface-active')).toBe('#333333');
        expect(style.getPropertyValue('--md-success')).toBe('#44aa66');
        expect(
            style.getPropertyValue('--md-extended-color-success-color')
        ).toBe('#44aa66');
        expect(style.getPropertyValue('--md-warning')).toBe('#cc8800');
        expect(
            style.getPropertyValue('--md-extended-color-warning-color')
        ).toBe('#cc8800');
    });

    it('should remove color palette when disabled', async () => {
        // First apply with enabled
        const enabledOverrides: UserThemeOverrides = {
            colors: {
                enabled: true,
                primary: '#ff0000',
            },
            backgrounds: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', enabledOverrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--md-primary')).toBe('#ff0000');

        // Then disable
        const disabledOverrides: UserThemeOverrides = {
            colors: { enabled: false },
            backgrounds: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', disabledOverrides, mockThemePlugin as any);

        expect(style.getPropertyValue('--md-primary')).toBe('');
    });

    it('removes semantic compatibility variables when colors are disabled', async () => {
        const style = document.documentElement.style;
        style.setProperty('--md-success', '#44aa66');
        style.setProperty('--md-extended-color-success-color', '#44aa66');
        style.setProperty('--md-warning', '#cc8800');
        style.setProperty('--md-extended-color-warning-color', '#cc8800');

        await applyMergedTheme(
            'light',
            {
                colors: { enabled: false },
                backgrounds: { enabled: false },
                typography: {},
                ui: {},
            },
            mockThemePlugin as any
        );

        expect(style.getPropertyValue('--md-success')).toBe('');
        expect(
            style.getPropertyValue('--md-extended-color-success-color')
        ).toBe('');
        expect(style.getPropertyValue('--md-warning')).toBe('');
        expect(
            style.getPropertyValue('--md-extended-color-warning-color')
        ).toBe('');
    });

    it('removes an omitted color while user colors remain enabled', async () => {
        const style = document.documentElement.style;
        style.setProperty('--md-secondary', '#00ff00');
        await applyMergedTheme(
            'light',
            {
                colors: { enabled: true, primary: '#ff0000' },
                backgrounds: { enabled: false },
                typography: {},
                ui: {},
            },
            mockThemePlugin as any
        );

        expect(style.getPropertyValue('--md-primary')).toBe('#ff0000');
        expect(style.getPropertyValue('--md-secondary')).toBe('');
    });

    it('should merge background layers correctly', async () => {
        const overrides: UserThemeOverrides = {
            backgrounds: {
                content: {
                    base: {
                        url: '/user-image.png',
                        opacity: 0.8,
                        sizePx: 400,
                        fit: false,
                        repeat: 'repeat',
                        color: '#ffffff',
                    },
                },
            },
            colors: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        expect(applyThemeBackgrounds).toHaveBeenCalledWith(
            expect.objectContaining({
                content: {
                    base: expect.objectContaining({
                        image: '/user-image.png',
                        opacity: 0.8,
                    }),
                    overlay: expect.any(Object),
                },
            }),
            expect.any(Object)
        );
    });

    it('should apply background color overrides when enabled', async () => {
        const overrides: UserThemeOverrides = {
            backgrounds: {
                enabled: true,
                content: {
                    base: {
                        url: null,
                        opacity: 0,
                        sizePx: 240,
                        fit: false,
                        repeat: 'repeat',
                        color: '#123456',
                    },
                },
            },
            colors: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--app-content-bg-1-color')).toBe(
            '#123456'
        );
    });

    it('should preserve theme background colors when overrides are disabled', async () => {
        const baselineColor = '#ffffff';
        document.documentElement.style.setProperty(
            '--app-content-bg-1-color',
            baselineColor
        );

        const overrides: UserThemeOverrides = {
            backgrounds: { enabled: false },
            colors: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        expect(
            document.documentElement.style.getPropertyValue(
                '--app-content-bg-1-color'
            )
        ).toBe(baselineColor);
    });

    it('should handle gradient visibility toggles', async () => {
        const overrides: UserThemeOverrides = {
            backgrounds: {
                headerGradient: { enabled: false },
                bottomNavGradient: { enabled: true },
            },
            colors: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        const style = document.documentElement.style;
        expect(style.getPropertyValue('--app-header-gradient-display')).toBe(
            'none'
        );
        expect(style.getPropertyValue('--app-bottomnav-gradient-display')).toBe(
            'block'
        );
    });

    it('does not resolve backgrounds again when only density changes', async () => {
        const backgrounds = { enabled: false } as const;
        const first: UserThemeOverrides = {
            density: { enabled: true, preset: 'compact' },
            backgrounds,
            colors: { enabled: false },
            typography: {},
            ui: {},
        };
        await applyMergedTheme('light', first, mockThemePlugin as any);
        vi.mocked(applyThemeBackgrounds).mockClear();

        await applyMergedTheme(
            'light',
            {
                ...first,
                density: { enabled: true, preset: 'spacious' },
            },
            mockThemePlugin as any
        );

        expect(document.documentElement.dataset.density).toBe('spacious');
        expect(applyThemeBackgrounds).not.toHaveBeenCalled();
    });

    it('should return early if theme plugin not found', async () => {
        (globalThis as any).useNuxtApp = () => ({
            $theme: undefined,
        });

        const overrides: UserThemeOverrides = {
            colors: { enabled: false },
            backgrounds: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, undefined);

        // Should not call applyThemeBackgrounds
        expect(applyThemeBackgrounds).not.toHaveBeenCalled();
    });

    it('should return early if theme load fails', async () => {
        mockLoadTheme.mockResolvedValue(null);

        const overrides: UserThemeOverrides = {
            colors: { enabled: false },
            backgrounds: { enabled: false },
            typography: {},
            ui: {},
        };

        await applyMergedTheme('light', overrides, mockThemePlugin as any);

        // Should not call applyThemeBackgrounds
        expect(applyThemeBackgrounds).not.toHaveBeenCalled();
    });

    it('applies the assistant message panel and keeps blur off unless chosen', async () => {
        const root = document.documentElement;
        const panel: UserThemeOverrides = {
            colors: { enabled: true, assistantMessage: '#ffffffcc' },
            backgrounds: { enabled: false },
        };
        await applyMergedTheme('light', panel, mockThemePlugin as any);
        expect(root.style.getPropertyValue('--app-assistant-message-bg')).toBe('#ffffffcc');
        expect(root.hasAttribute('data-assistant-surface')).toBe(true);
        expect(root.style.getPropertyValue('--app-assistant-message-backdrop')).toBe('');

        await applyMergedTheme('light', { ...panel, chat: { assistantBlur: true } }, mockThemePlugin as any);
        expect(root.style.getPropertyValue('--app-assistant-message-backdrop')).toBe('blur(12px)');

        await applyMergedTheme('light', { colors: { enabled: false }, chat: {} }, mockThemePlugin as any);
        expect(root.style.getPropertyValue('--app-assistant-message-bg')).toBe('');
        expect(root.style.getPropertyValue('--app-assistant-message-backdrop')).toBe('');
        expect(root.hasAttribute('data-assistant-surface')).toBe(false);
    });

    it('toggles inside placement for user and assistant message buttons separately', async () => {
        const root = document.documentElement;
        await applyMergedTheme('light', { chat: { userActionsInside: true } }, mockThemePlugin as any);
        expect(root.hasAttribute('data-user-actions-inside')).toBe(true);
        expect(root.hasAttribute('data-assistant-actions-inside')).toBe(false);
        await applyMergedTheme('light', { chat: { assistantActionsInside: true } }, mockThemePlugin as any);
        expect(root.hasAttribute('data-user-actions-inside')).toBe(false);
        expect(root.hasAttribute('data-assistant-actions-inside')).toBe(true);
        await applyMergedTheme('light', {}, mockThemePlugin as any);
        expect(root.hasAttribute('data-assistant-actions-inside')).toBe(false);
    });

    it('shows the theme layer and reports an area whose stored image is missing, without changing the preference', async () => {
        const photo = { url: 'internal-file://sha256:gone', opacity: 0.4, fit: true };
        const overrides: UserThemeOverrides = { backgrounds: { enabled: true, content: { base: photo } } };
        const onMissingBackgroundImages = vi.fn();
        resolveToken.mockResolvedValueOnce(null);
        await applyMergedTheme('light', overrides, mockThemePlugin as any, undefined, { onMissingBackgroundImages });
        expect(onMissingBackgroundImages).toHaveBeenCalledWith([{ area: 'content', hash: 'sha256:gone' }]);
        const applied = vi.mocked(applyThemeBackgrounds).mock.calls.at(-1)![0]!;
        expect(applied.content?.base).toEqual({ image: '/base.png', opacity: 0.2, color: '#ffffff' });
        expect(overrides.backgrounds?.content?.base?.url).toBe('internal-file://sha256:gone');

        __resetMergedThemeApplicationState();
        onMissingBackgroundImages.mockClear();
        resolveToken.mockResolvedValueOnce('blob:present');
        await applyMergedTheme('light', overrides, mockThemePlugin as any, undefined, { onMissingBackgroundImages });
        expect(onMissingBackgroundImages).not.toHaveBeenCalled();
    });

    it('marks a visible user sidebar image so opaque sidebar panels can reveal it', async () => {
        const root = document.documentElement;
        const sidebar = { url: '/sidebar-repeater.v2.webp', opacity: 0.4 };
        await applyMergedTheme('light', { backgrounds: { enabled: true, sidebar } }, mockThemePlugin as any);
        expect(root.hasAttribute('data-custom-sidebar-background')).toBe(true);
        __resetMergedThemeApplicationState();
        await applyMergedTheme('light', { backgrounds: { enabled: true, sidebar: { ...sidebar, opacity: 0 } } }, mockThemePlugin as any);
        expect(root.hasAttribute('data-custom-sidebar-background')).toBe(false);
        __resetMergedThemeApplicationState();
        resolveToken.mockResolvedValueOnce(null);
        await applyMergedTheme('light', { backgrounds: { enabled: true, sidebar: { url: 'internal-file://sha256:gone', opacity: 0.4 } } }, mockThemePlugin as any);
        expect(root.hasAttribute('data-custom-sidebar-background')).toBe(false);
    });
});
