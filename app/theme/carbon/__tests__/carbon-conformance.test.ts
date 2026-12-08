import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import carbonTheme from '../theme';
import carbonIcons from '../icons.config';

const root = resolve(process.cwd(), 'app/theme/carbon');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const styles = read('styles.css');
const sources = [
    ['styles.css', styles],
    ['theme.ts', read('theme.ts')],
    ['components/ChatInput.vue', read('components/ChatInput.vue')],
    ...readdirSync(resolve(root, 'styles'))
        .filter((file) => file.endsWith('.ts'))
        .map((file) => [`styles/${file}`, read(`styles/${file}`)] as const),
] as const;

/** The declaration block for the first rule whose selector starts with `selector`. */
function block(selector: string): string {
    const start = styles.indexOf(`${selector} {`);
    expect(start, `missing ${selector}`).toBeGreaterThanOrEqual(0);
    return styles.slice(start, styles.indexOf('\n}', start));
}

const whiteTokens = block('html[data-theme="carbon"]');
const g100Tokens = block('html[data-theme="carbon"].dark');

describe('carbon theme conformance', () => {
    it('uses Carbon v11 White and Gray 100 layer and interaction tokens', () => {
        for (const token of [
            '--cds-background: #ffffff',
            '--cds-layer-01: #f4f4f4',
            '--cds-interactive: #0f62fe',
            '--cds-focus: #0f62fe',
            '--cds-button-primary: #0f62fe',
            '--cds-tag-background-red: #ffd7d9',
        ]) {
            expect(whiteTokens).toContain(token);
        }
        for (const token of [
            '--cds-background: #161616',
            '--cds-layer-01: #262626',
            '--cds-interactive: #4589ff',
            '--cds-focus: #ffffff',
            '--cds-button-primary: #0f62fe',
            '--cds-tag-background-red: #a2191f',
        ]) {
            expect(g100Tokens).toContain(token);
        }
    });

    it('declares the Carbon spacing scale and motion tokens', () => {
        for (const token of [
            '--cds-spacing-01: 2px',
            '--cds-spacing-05: 16px',
            '--cds-spacing-13: 160px',
            '--cds-duration-fast-01: 70ms',
            '--cds-duration-fast-02: 110ms',
            '--cds-duration-moderate-01: 150ms',
            '--cds-duration-moderate-02: 240ms',
            '--cds-duration-slow-01: 400ms',
            '--cds-duration-slow-02: 700ms',
            '--cds-easing-standard-productive: cubic-bezier(0.2, 0, 0.38, 0.9)',
            '--cds-easing-entrance-productive: cubic-bezier(0, 0, 0.38, 0.9)',
            '--cds-easing-exit-productive: cubic-bezier(0.2, 0, 1, 0.9)',
            '--cds-easing-exit-expressive: cubic-bezier(0.4, 0.14, 1, 1)',
        ]) {
            expect(whiteTokens).toContain(token);
        }
        expect(carbonTheme.motion).toMatchObject({
            durationFast: '110ms',
            durationMedium: '150ms',
            durationSlow: '240ms',
            easingStandard: 'cubic-bezier(0.2, 0, 0.38, 0.9)',
        });
    });

    it('is square: every radius token is zero', () => {
        expect(carbonTheme.borderRadiusSmall).toBe('0px');
        expect(carbonTheme.borderRadius).toBe('0px');
        expect(carbonTheme.borderRadiusLarge).toBe('0px');
        expect(styles).toContain('--ui-radius: 0');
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

    it('uses productive type: no text under 12px and only Plex weights 300/400/600', () => {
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

    it('keeps 48px icon-only controls and the inset Carbon focus ring', () => {
        expect((carbonTheme.ui as any).modal.slots.close).toContain('size-[48px]');
        expect(styles).toMatch(/outline:\s*2px solid var\(--cds-focus\)/);
        expect(styles).toMatch(/outline-offset:\s*-2px/);
    });

    it('scopes every rule to the carbon theme', () => {
        expect(styles).not.toMatch(/data-theme=["'](?:blank|retro|cyberpunk)["']/);
        expect(styles).not.toMatch(/^\[data-theme=/m);
        expect(styles).not.toMatch(/^\.dark \[data-theme/m);
    });
});
