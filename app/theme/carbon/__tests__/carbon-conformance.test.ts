/**
 * Carbon-specific design checks. Host requirements shared by every theme
 * (validation, contrast, 16px phone inputs, referenced assets) live in
 * _shared/__tests__/theme-conformance.test.ts.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import carbonTheme from '../theme';
import carbonIcons from '../icons.config';
import { generateThemeCssVariables } from '../../_shared/generate-css-variables';

const root = resolve(process.cwd(), 'app/theme/carbon');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const styles = read('styles.css');
const sources = [
    ['styles.css', styles],
    ['theme.ts', read('theme.ts')],
    // Only check rules Carbon uses. It replaces the default chat weights.
    ['resolved selectors', Object.values(carbonTheme.cssSelectors ?? {})
        .flatMap(rule => Object.entries(rule.style ?? {}))
        .map(([key, value]) => `${key}: '${value}'`).join('\n')],
    ['shell-recipes.ts', read('../_shared/shell-recipes.ts')],
    ['composer-shell-base.css', read('../_shared/composer-shell-base.css')],
    ...readdirSync(resolve(root, 'styles'))
        .filter((file) => file.endsWith('.ts'))
        .map((file) => [`styles/${file}`, read(`styles/${file}`)] as const),
] as const;

/** The declaration block for the first rule whose selector starts with `selector`. */
function block(source: string, selector: string): string {
    const start = source.indexOf(`${selector} {`);
    expect(start, `missing ${selector}`).toBeGreaterThanOrEqual(0);
    return source.slice(start, source.indexOf('\n}', start));
}

/** Custom properties declared directly in a CSS block. */
function declarations(cssBlock: string): Map<string, string> {
    return new Map(
        [...cssBlock.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()])
    );
}

const whiteTokens = block(styles, 'html[data-theme="carbon"]');
const g100Tokens = block(styles, 'html[data-theme="carbon"].dark');

// What the theme compiler emits for theme.ts, per mode.
const generated = generateThemeCssVariables(carbonTheme);
const generatedLight = declarations(block(generated, 'html[data-theme="carbon"]'));
const darkSelector = [
    'html[data-theme="carbon"].dark', '.dark html[data-theme="carbon"]',
    'html.dark-high-contrast[data-theme="carbon"]', '.dark-high-contrast html[data-theme="carbon"]',
    'html.dark-medium-contrast[data-theme="carbon"]', '.dark-medium-contrast html[data-theme="carbon"]',
].join(', ');
const generatedDark = new Map([
    ...generatedLight,
    ...declarations(block(generated, darkSelector)),
]);

describe('carbon theme conformance', () => {
    it('compiles to Carbon v11 White and Gray 100 roles', () => {
        expect(Object.fromEntries(
            ['--md-surface', '--md-surface-container-low', '--md-primary', '--md-on-surface', '--md-outline-variant', '--md-focus-ring', '--md-focus-ring-inset']
                .map((name) => [name, generatedLight.get(name)])
        )).toEqual({
            '--md-surface': '#ffffff', // $background
            '--md-surface-container-low': '#f4f4f4', // $layer-01
            '--md-primary': '#0f62fe', // $button-primary
            '--md-on-surface': '#161616', // $text-primary
            '--md-outline-variant': '#c6c6c6', // $border-subtle-01
            '--md-focus-ring': '#0f62fe', // $focus
            '--md-focus-ring-inset': '#ffffff', // $focus-inset
        });
        expect(Object.fromEntries(
            ['--md-surface', '--md-surface-container-low', '--md-primary', '--md-on-surface', '--md-outline-variant', '--md-focus-ring', '--md-focus-ring-inset']
                .map((name) => [name, generatedDark.get(name)])
        )).toEqual({
            '--md-surface': '#161616',
            '--md-surface-container-low': '#262626',
            '--md-primary': '#0f62fe',
            '--md-on-surface': '#f4f4f4',
            '--md-outline-variant': '#525252',
            '--md-focus-ring': '#ffffff',
            '--md-focus-ring-inset': '#161616',
        });
        // Carbon focus is drawn 2px inside the control's edge.
        expect(generatedLight.get('--app-focus-ring-offset')).toBe('-2px');
    });

    it('aliases Carbon tokens only to variables the theme generates', () => {
        const white = declarations(whiteTokens);
        const aliases = [...white].filter(([, value]) => /^var\(--(?:md|app|ui)-/.test(value));
        expect(aliases.length).toBeGreaterThan(20);
        for (const [token, value] of aliases) {
            const target = value.match(/^var\((--[a-z0-9-]+)/)![1]!;
            expect(generatedLight.has(target), `${token} -> ${target} (light)`).toBe(true);
            expect(generatedDark.has(target), `${token} -> ${target} (dark)`).toBe(true);
        }
        // A Gray 100 redeclaration would silently shadow the alias in dark mode.
        const dark = declarations(g100Tokens);
        expect(aliases.map(([token]) => token).filter((token) => dark.has(token))).toEqual([]);
    });

    it('keeps spec values for Carbon-only tokens', () => {
        for (const token of [
            '--cds-interactive: #0f62fe',
            '--cds-link-primary: #0f62fe',
            '--cds-tag-background-red: #ffd7d9',
            '--cds-spacing-01: 2px',
            '--cds-spacing-05: 16px',
            '--cds-spacing-13: 160px',
            '--cds-duration-fast-01: 70ms',
            '--cds-duration-slow-01: 400ms',
            '--cds-duration-slow-02: 700ms',
            '--cds-easing-exit-expressive: cubic-bezier(0.4, 0.14, 1, 1)',
        ]) {
            expect(whiteTokens).toContain(token);
        }
        for (const token of [
            '--cds-interactive: #4589ff',
            '--cds-link-primary: #78a9ff',
            '--cds-tag-background-red: #a2191f',
            '--cds-button-tertiary: #ffffff',
        ]) {
            expect(g100Tokens).toContain(token);
        }
    });

    it('uses Carbon productive motion', () => {
        expect(carbonTheme.motion).toEqual({
            durationFast: '110ms', // $duration-fast-02
            durationMedium: '150ms', // $duration-moderate-01
            durationSlow: '240ms', // $duration-moderate-02
            easingStandard: 'cubic-bezier(0.2, 0, 0.38, 0.9)',
            easingEntrance: 'cubic-bezier(0, 0, 0.38, 0.9)',
            easingExit: 'cubic-bezier(0.2, 0, 1, 0.9)',
            easingEmphasized: 'cubic-bezier(0.4, 0.14, 0.3, 1)', // standard, expressive
        });
    });

    it('maps the type roles onto the Carbon productive type set', () => {
        const type = carbonTheme.typography!;
        expect(type.bodyMedium).toMatchObject({ fontSize: '14px', lineHeight: '20px', letterSpacing: '0.16px' }); // body-01
        expect(type.bodyLarge).toMatchObject({ fontSize: '16px', lineHeight: '24px' }); // body-02
        expect(type.labelMedium).toMatchObject({ fontSize: '12px', lineHeight: '16px', letterSpacing: '0.32px' }); // label-01
        expect(type.titleSmall).toMatchObject({ fontSize: '14px', lineHeight: '18px', fontWeight: '600' }); // heading-compact-01
        expect(type.headlineSmall).toMatchObject({ fontSize: '20px', lineHeight: '28px' }); // heading-03
        for (const [role, style] of Object.entries(type)) {
            expect(parseFloat(style!.fontSize!), `${role} size`).toBeGreaterThanOrEqual(12);
            expect(['400', '600'], `${role} weight`).toContain(style!.fontWeight);
        }
    });

    it('is square, with the 48px UI shell rail', () => {
        expect(carbonTheme.borderRadiusSmall).toBe('0px');
        expect(carbonTheme.borderRadius).toBe('0px');
        expect(carbonTheme.borderRadiusLarge).toBe('0px');
        expect(carbonTheme.layout).toMatchObject({ railWidth: 48, fabRadius: '0px' });
        expect((carbonTheme.ui as any).modal.slots.close).toContain('size-[48px]');
    });

    it('maps every icon token to the Carbon icon set', () => {
        const nonCarbon = Object.entries(carbonIcons).filter(
            ([, icon]) => !icon.startsWith('carbon:'),
        );
        // Carbon ships no heading glyphs; those three fall back to tabler.
        expect(nonCarbon.map(([token]) => token).sort()).toEqual([
            'editor.insert.heading-1',
            'editor.insert.heading-2',
            'editor.insert.heading-3',
        ]);
    });

    it('uses productive type in component styles: no text under 12px and only Plex weights 300/400/600', () => {
        for (const [name, source] of sources) {
            const sizes = [
                ...source.matchAll(
                    /(?:font-size:\s*|fontSize:\s*'|(?<!class~=['"])text-\[)(\d+(?:\.\d+)?)(px|rem)/g,
                ),
            ].map((m) => (m[2] === 'rem' ? Number(m[1]) * 16 : Number(m[1])));
            expect(sizes.filter((s) => s > 0 && s < 12), `${name} sub-12px text`).toEqual([]);

            const weights = [
                ...source.matchAll(/(?:font-weight:\s*|fontWeight:\s*')(\d{3})/g),
            ].map((m) => Number(m[1]));
            expect(
                weights.filter((w) => ![300, 400, 600].includes(w)),
                `${name} off-scale weight`,
            ).toEqual([]);
        }
    });

    it('scopes every rule to the carbon theme', () => {
        expect(styles).not.toMatch(/data-theme=["'](?:blank|retro|cyberpunk|material)["']/);
        expect(styles).not.toMatch(/^\[data-theme=/m);
        expect(styles).not.toMatch(/^\.dark \[data-theme/m);
    });
});
