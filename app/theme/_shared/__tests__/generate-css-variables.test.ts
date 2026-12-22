import { describe, it, expect } from 'vitest';
import { generateThemeCssVariables } from '../generate-css-variables';

const baseTheme = {
    name: 'test',
    colors: {
        primary: '#000000',
        secondary: '#111111',
        surface: '#ffffff',
    },
} as const;

describe('generateThemeCssVariables', () => {
    it('emits light and dark palettes with semantic and custom color tokens', () => {
        const css = generateThemeCssVariables({
            ...baseTheme,
            colors: {
                ...baseTheme.colors,
                onPrimary: '#ffffff',
                infoHover: '#222222',
                surfaceActive: '#333333',
                workspaceAccent: '#445566',
                dark: {
                    primary: '#888888',
                    surface: '#121212',
                    workspaceAccent: '#aabbcc',
                },
            },
        });
        const [light, dark] = css.split('html[data-theme="test"].dark');

        expect(light).toContain('html[data-theme="test"]');
        expect(light).toContain('--md-primary: #000000;');
        expect(light).toContain('--md-secondary: #111111;');
        expect(light).toContain('--md-surface: #ffffff;');
        expect(light).toContain('--md-on-primary: #ffffff;');
        expect(light).toContain('--md-info-hover: #222222;');
        expect(light).toContain('--md-surface-active: #333333;');
        expect(light).toContain('--md-workspace-accent: #445566;');
        expect(dark).toContain('--md-primary: #888888;');
        expect(dark).toContain('--md-surface: #121212;');
        expect(dark).toContain('--md-workspace-accent: #aabbcc;');
    });

    it('includes font variables for light palette', () => {
        const css = generateThemeCssVariables({
            ...baseTheme,
            fonts: {
                sans: '"Inter", sans-serif',
                heading: '"Space Grotesk", sans-serif',
                baseSize: '18px',
                baseWeight: '500',
            },
        });

        expect(css).toContain('--font-sans: "Inter", sans-serif;');
        expect(css).toContain('--font-heading: "Space Grotesk", sans-serif;');
        expect(css).toContain('--app-font-size-root: 18px;');
        expect(css).toContain('--app-font-weight-root: 500;');
    });

    it('includes dark font variables even without dark colors', () => {
        const css = generateThemeCssVariables({
            ...baseTheme,
            fonts: {
                heading: '"Space Grotesk", sans-serif',
                dark: {
                    heading: '"Space Grotesk Bold", sans-serif',
                    baseSize: '17px',
                    baseWeight: '600',
                },
            },
        });

        expect(css).toContain('--font-heading: "Space Grotesk", sans-serif;');
        expect(css).toContain(
            '--font-heading: "Space Grotesk Bold", sans-serif;'
        );
        expect(css).toMatch(/\.dark html\[data-theme="test"]/);
        expect(css).toContain('--app-font-size-root: 17px;');
        expect(css).toContain('--app-font-weight-root: 600;');
    });

    it('emits optional semantic shape tiers for theme authors', () => {
        const css = generateThemeCssVariables({
            ...baseTheme,
            borderWidthSubtle: '1px',
            borderWidth: '2px',
            borderWidthStrong: '4px',
            borderRadiusSmall: '3px',
            borderRadius: '8px',
            borderRadiusLarge: '16px',
        });

        expect(css).toContain('--md-border-width-subtle: 1px;');
        expect(css).toContain('--md-border-width: 2px;');
        expect(css).toContain('--md-border-width-strong: 4px;');
        expect(css).toContain('--md-border-radius-small: 3px;');
        expect(css).toContain('--md-border-radius: 8px;');
        expect(css).toContain('--md-border-radius-large: 16px;');
    });

    it('emits explicitly authored density, focus, motion, and elevation tokens', () => {
        const css = generateThemeCssVariables({
            ...baseTheme,
            density: {
                controlHeightSmall: '28px',
                controlHeightMedium: '36px',
                controlHeightLarge: '44px',
                spaceControl: '8px',
                spaceSection: '16px',
            },
            focus: { ringColor: '#123456', ringOffset: '3px' },
            motion: {
                durationFast: '100ms',
                durationMedium: '200ms',
                durationSlow: '300ms',
                easingStandard: 'ease-out',
            },
            elevation: {
                low: '0 1px 2px rgb(0 0 0 / 0.05)',
                medium: '0 2px 4px rgb(0 0 0 / 0.1)',
                high: '0 8px 16px rgb(0 0 0 / 0.15)',
            },
        });

        expect(css).toContain('--app-control-height-medium: 36px;');
        expect(css).toContain('--app-space-section: 16px;');
        expect(css).toContain('--md-focus-ring: #123456;');
        expect(css).toContain('--app-focus-ring-offset: 3px;');
        expect(css).toContain('--app-motion-duration-medium: 200ms;');
        expect(css).toContain('--app-elevation-high: 0 8px 16px rgb(0 0 0 / 0.15);');
    });

    it('emits extended motion, pill radius, type scale and layout tokens', () => {
        const css = generateThemeCssVariables({
            ...baseTheme,
            borderRadiusPill: '0px',
            motion: {
                easingEntrance: 'cubic-bezier(0, 0, 0.38, 0.9)',
                easingExit: 'cubic-bezier(0.2, 0, 1, 0.9)',
                easingEmphasized: 'cubic-bezier(0.4, 0.14, 0.3, 1)',
            },
            typography: {
                titleMedium: {
                    fontSize: '16px',
                    lineHeight: '24px',
                    fontWeight: 500,
                    letterSpacing: '0.15px',
                },
            },
            layout: { railWidth: 80, fabSize: '56px', fabRadius: '16px', navItemHeight: '64px' },
        });

        expect(css).toContain('--app-radius-pill: 0px;');
        expect(css).toContain('--app-motion-easing-entrance: cubic-bezier(0, 0, 0.38, 0.9);');
        expect(css).toContain('--app-motion-easing-exit: cubic-bezier(0.2, 0, 1, 0.9);');
        expect(css).toContain('--app-motion-easing-emphasized: cubic-bezier(0.4, 0.14, 0.3, 1);');
        expect(css).toContain('--app-type-title-medium-size: 16px;');
        expect(css).toContain('--app-type-title-medium-line-height: 24px;');
        expect(css).toContain('--app-type-title-medium-weight: 500;');
        expect(css).toContain('--app-type-title-medium-tracking: 0.15px;');
        expect(css).toContain('--app-rail-width: 80px;');
        expect(css).toContain('--app-fab-size: 56px;');
        expect(css).toContain('--app-nav-item-height: 64px;');
    });

    it('emits mode-specific focus and elevation in the dark block only', () => {
        const css = generateThemeCssVariables({
            ...baseTheme,
            focus: {
                ringColor: '#0f62fe',
                insetColor: '#ffffff',
                ringOffset: '-2px',
                dark: { ringColor: '#ffffff', insetColor: '#161616' },
            },
            elevation: { low: '0 1px 2px #0003', dark: { low: 'none' } },
        });
        const [light, dark = ''] = css.split('html[data-theme="test"].dark');

        expect(light).toContain('--md-focus-ring: #0f62fe;');
        expect(light).toContain('--md-focus-ring-inset: #ffffff;');
        expect(light).toContain('--app-focus-ring-offset: -2px;');
        expect(light).toContain('--app-elevation-low: 0 1px 2px #0003;');
        expect(dark).toContain('--md-focus-ring: #ffffff;');
        expect(dark).toContain('--md-focus-ring-inset: #161616;');
        expect(dark).toContain('--app-elevation-low: none;');
        expect(dark).not.toContain('--app-focus-ring-offset');
    });
});

it('emits dark contrast modes and preserves explicit extended semantic values', () => {
    const css = generateThemeCssVariables({
        ...baseTheme,
        colors: {
            ...baseTheme.colors,
            extendedColorSuccessColor: 'lime',
            success: 'green',
            warning: 'orange',
            dark: { success: 'teal', warning: 'yellow' },
        },
    });
    expect(css).toContain('--md-success: green;');
    expect(css).toContain('--md-extended-color-success-color: lime;');
    expect(css).toContain('--md-extended-color-warning-color: orange;');
    expect(css).toContain('html.dark-high-contrast[data-theme="test"]');
    expect(css).toContain('html.dark-medium-contrast[data-theme="test"]');
    expect(css).toContain('--md-extended-color-success-color: teal;');
    expect(css).toContain('--md-extended-color-warning-color: yellow;');
});

it('does not serialize unsafe token keys or declaration values', () => {
    const css = generateThemeCssVariables({
        ...baseTheme,
        colors: { ...baseTheme.colors, 'evil: red;': 'red', primary: 'red; evil: red' },
        fonts: { sans: 'evil/*' },
    });
    expect(css).not.toContain('evil');
});
