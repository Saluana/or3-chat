import { describe, expect, it } from 'vitest';
import { validateThemeDefinition } from '../validate-theme';
import type { ThemeDefinition } from '../types';

function createTheme(primary: string): ThemeDefinition {
    return {
        name: 'test-theme',
        colors: {
            primary,
            secondary: '#334455',
            surface: '#ffffff',
        },
    };
}

describe('validateThemeDefinition color validation', () => {
    it('accepts modern CSS colors and rejects invalid colors', () => {
        const valid = validateThemeDefinition(createTheme('rgb(10 20 30 / 40%)'));
        expect(valid.valid).toBe(true);
        expect(valid.errors.some((error) => error.code === 'THEME_005')).toBe(false);
        const result = validateThemeDefinition(createTheme('not-a-color-value'));
        expect(result.valid).toBe(false);
        expect(result.errors.some((error) => error.code === 'THEME_005')).toBe(true);
    });
});

describe('validateThemeDefinition safe declarative values', () => {
    it('rejects external stylesheets and declaration injection', () => {
        const theme = createTheme('#3366ff');
        theme.stylesheets = ['https://cdn.example/theme.css'];
        theme.overrides = {
            button: { style: { color: 'red; background: url(https://evil.test/x)' } },
        };

        const result = validateThemeDefinition(theme);
        expect(result.valid).toBe(false);
        expect(result.errors.map((error) => error.code)).toEqual(
            expect.arrayContaining(['THEME_017', 'THEME_019'])
        );
    });

    it('warns for a legacy component override and rejects incompatible contracts', () => {
        const legacy = createTheme('#3366ff');
        legacy.customComponents = { 'chat-input': './components/Input.vue' };
        expect(validateThemeDefinition(legacy).warnings).toEqual(
            expect.arrayContaining([expect.objectContaining({ code: 'THEME_020' })])
        );

        const incompatible = {
            ...legacy,
            componentContractVersion: 2,
        } as unknown as Parameters<typeof validateThemeDefinition>[0];
        expect(validateThemeDefinition(incompatible).errors).toEqual(
            expect.arrayContaining([expect.objectContaining({ code: 'THEME_021' })])
        );
    });

    it('rejects event handlers in override props', () => {
        const theme = createTheme('#3366ff');
        theme.overrides = {
            button: { onClick: 'javascript:alert(1)' },
        };
        expect(validateThemeDefinition(theme).errors).toEqual(
            expect.arrayContaining([expect.objectContaining({ code: 'THEME_022' })])
        );
    });

    it('rejects unsafe appearance token values', () => {
        const theme = createTheme('#3366ff');
        theme.density = { controlHeightMedium: 'calc(20px); color: red' };
        theme.motion = { durationFast: 'forever' };
        theme.elevation = { low: '0 1px 2px black; color: red' };

        const result = validateThemeDefinition(theme);
        expect(result.errors.map((error) => error.code)).toEqual(
            expect.arrayContaining(['THEME_025', 'THEME_027', 'THEME_029'])
        );
    });
});

describe('validateThemeDefinition extended appearance tokens', () => {
    const codes = (theme: ThemeDefinition) =>
        validateThemeDefinition(theme).errors.map((error) => error.code);

    it('accepts bounded negative focus offsets and rejects ones outside -4px..8px', () => {
        const inside = createTheme('#3366ff');
        inside.focus = { ringOffset: '-2px', insetColor: '#ffffff', dark: { ringOffset: '0' } };
        expect(codes(inside)).toEqual([]);

        const outside = createTheme('#3366ff');
        outside.focus = { ringOffset: '-6px', dark: { ringOffset: '12px' } };
        expect(codes(outside).filter((code) => code === 'THEME_025')).toHaveLength(2);
    });

    it('validates layout, pill radius, easing and type scale tokens', () => {
        const valid = createTheme('#3366ff');
        valid.borderRadiusPill = '0';
        valid.layout = { railWidth: 80, fabSize: '56px' };
        valid.motion = { easingEntrance: 'cubic-bezier(0, 0, 0.38, 0.9)' };
        valid.typography = {
            labelSmall: { fontSize: '11px', lineHeight: '16px', fontWeight: 500, letterSpacing: '-0.5px' },
        };
        expect(codes(valid)).toEqual([]);

        const invalid = createTheme('#3366ff');
        invalid.borderRadiusPill = '-1px';
        invalid.layout = { railWidth: 300 };
        invalid.motion = { easingExit: 'ease; color: red' };
        invalid.typography = {
            bodyLarge: { fontWeight: 450, lineHeight: 'huge' },
            caption: { fontSize: '12px' },
        } as ThemeDefinition['typography'];
        expect(codes(invalid)).toEqual(
            expect.arrayContaining(['THEME_018', 'THEME_025', 'THEME_028', 'THEME_030'])
        );
        expect(codes(invalid).filter((code) => code === 'THEME_030')).toHaveLength(3);
    });
});

describe('validateThemeDefinition token-referencing colors', () => {
    it('accepts var() and color-mix() palette entries that reference other tokens', () => {
        const theme = createTheme('#6750a4');
        theme.colors.primaryHover = 'color-mix(in srgb, var(--md-primary) 92%, var(--md-on-primary))';
        theme.colors.surfaceHover = 'color-mix(in oklab, var(--md-on-surface) 8%, var(--md-surface))';
        theme.colors.borderColor = 'var(--md-outline)';
        theme.colors.textMuted = 'color-mix(in srgb, #1d1b20 70%, transparent)';
        theme.colors.dark = { surfaceHover: 'color-mix(in srgb, var(--md-on-surface) 8%, var(--md-surface))' };

        const result = validateThemeDefinition(theme);
        expect(result.errors).toEqual([]);
    });

    it('rejects malformed mixes and reference cycles', () => {
        const malformed = createTheme('#6750a4');
        malformed.colors.primaryHover = 'color-mix(in srgb, var(--md-primary) 92%)';
        expect(validateThemeDefinition(malformed).errors.map((error) => error.code)).toContain('THEME_005');

        const cyclic = createTheme('#6750a4');
        cyclic.colors.primaryHover = 'color-mix(in srgb, var(--md-primary-active) 92%, white)';
        cyclic.colors.primaryActive = 'var(--md-primary-hover)';
        const cycle = validateThemeDefinition(cyclic).errors.find((error) => error.code === 'THEME_031');
        expect(cycle?.message).toContain('--md-primary-hover -> --md-primary-active -> --md-primary-hover');
    });
});
