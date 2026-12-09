/**
 * Shared conformance suite for every built-in theme.
 *
 * Themes are enumerated from the generated manifest, so a new theme directory
 * is covered automatically once it compiles. Each check encodes a host
 * requirement (accessibility floors, assets the theme references, valid
 * tokens) rather than one theme's design scale; theme-specific scale tests
 * stay next to their theme.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { GENERATED_THEME_METADATA } from '../theme-manifest.generated';
import { loadThemeManifest } from '../theme-manifest';
import { validateThemeDefinition } from '../validate-theme';
import { compileThemeDefinition } from '../compile-theme';
import type { ThemeDefinition } from '../types';

const THEME_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MOBILE_SAFE_FONT = /max-(?:md|lg):text-\[16px\]!?|max-(?:md|lg):text-base!?/;
const ICON_NAME = /^(?:i-[a-z0-9-]+|[a-z0-9-]+:[a-z0-9-]+)$/;

const definitions = new Map<string, Promise<ThemeDefinition>>();
function loadDefinition(name: string): Promise<ThemeDefinition> {
    let pending = definitions.get(name);
    if (!pending) {
        pending = loadThemeManifest().then(async ({ entries }) => {
            const entry = entries.find((candidate) => candidate.name === name);
            if (!entry) throw new Error(`Theme "${name}" is not in the manifest`);
            return (await entry.loader()).default as ThemeDefinition;
        });
        definitions.set(name, pending);
    }
    return pending;
}

function relativeLuminance(hex: string): number | null {
    const value = hex.trim().replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(value)) return null;
    const [r, g, b] = [0, 2, 4]
        .map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255)
        .map((channel) =>
            channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
        ) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, or null when either color is not a literal #rrggbb. */
function contrast(foreground?: string, background?: string): number | null {
    if (!foreground || !background) return null;
    const fg = relativeLuminance(foreground);
    const bg = relativeLuminance(background);
    if (fg === null || bg === null) return null;
    const [high, low] = fg > bg ? [fg, bg] : [bg, fg];
    return (high + 0.05) / (low + 0.05);
}

function modePalettes(definition: ThemeDefinition) {
    const light = definition.colors as unknown as Record<string, string | undefined>;
    const dark = { ...light, ...(definition.colors.dark as Record<string, string | undefined> | undefined) };
    return { light, dark };
}

function slotClasses(
    ui: Record<string, any> | undefined,
    component: string,
    slot = 'base'
): string {
    const classes = ui?.[component]?.slots?.[slot];
    return Array.isArray(classes) ? classes.join(' ') : String(classes ?? '');
}

describe('built-in theme manifest', () => {
    it('lists every source theme directory with a theme.ts', () => {
        const names = GENERATED_THEME_METADATA.map((entry) => entry.dirName).sort();
        const directories = ['blank', 'cyberpunk', 'material', 'retro'].filter((dir) =>
            existsSync(resolve(THEME_ROOT, dir, 'theme.ts'))
        );
        for (const dir of directories) expect(names).toContain(dir);
    });
});

describe.each(GENERATED_THEME_METADATA.map((entry) => [entry.name, entry] as const))(
    '%s theme conformance',
    (name, metadata) => {
        it('validates without errors and compiles', async () => {
            const definition = await loadDefinition(name);
            const result = validateThemeDefinition(definition);
            expect(result.errors).toEqual([]);
            expect(definition.name).toBe(name);
            expect(() => compileThemeDefinition(definition)).not.toThrow();
        });

        it('keeps body text readable (WCAG AA) in light and dark mode', async () => {
            const { light, dark } = modePalettes(await loadDefinition(name));
            for (const palette of [light, dark]) {
                const ratio = contrast(palette.onSurface, palette.surface);
                if (ratio !== null) expect(ratio).toBeGreaterThanOrEqual(4.5);
            }
        });

        it('keeps editable Nuxt UI controls at 16px on phones', async () => {
            const { ui } = await loadDefinition(name);
            const editable: Array<[string, string]> = [
                ['input', 'base'],
                ['textarea', 'base'],
                ['select', 'base'],
                ['selectMenu', 'input'],
            ];
            for (const [component, slot] of editable) {
                const classes = slotClasses(ui as Record<string, any>, component, slot);
                // Themes without a recipe inherit the host's mobile-safe default.
                if (classes) expect(classes, `${component}.${slot}`).toMatch(MOBILE_SAFE_FONT);
            }
        });

        it('ships every stylesheet, custom component and behavior it references', async () => {
            const definition = await loadDefinition(name);
            const themeDir = resolve(THEME_ROOT, metadata.dirName);
            for (const sheet of definition.stylesheets ?? []) {
                const local = sheet.replace(/^~\/theme\/[^/]+\//, './');
                expect(existsSync(resolve(themeDir, local)), sheet).toBe(true);
            }
            for (const path of Object.values(definition.customComponents ?? {})) {
                if (path) expect(existsSync(resolve(themeDir, path)), path).toBe(true);
            }
            if (definition.behavior) {
                expect(existsSync(resolve(themeDir, definition.behavior)), definition.behavior).toBe(true);
            }
        });

        it('uses well-formed icon names', async () => {
            const definition = await loadDefinition(name);
            const iconFile = resolve(THEME_ROOT, metadata.dirName, 'icons.config.ts');
            const icons = { ...(definition.icons ?? {}) };
            for (const [token, icon] of Object.entries(icons)) {
                expect(icon, token).toMatch(ICON_NAME);
            }
            if (existsSync(iconFile)) {
                expect(readFileSync(iconFile, 'utf8')).not.toMatch(/from ['"]~\//);
            }
        });
    }
);
