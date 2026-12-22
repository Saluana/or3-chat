/**
 * @module app/theme/_shared/generate-css-variables
 *
 * Purpose:
 * Generates CSS variable blocks from theme definitions.
 *
 * Behavior:
 * - Produces light and optional dark CSS variable blocks
 * - Adds font and border variables when configured
 *
 * Constraints:
 * - Only string values are emitted as variables
 *
 * Non-Goals:
 * - Validating color values
 */

import type {
    ThemeDefinition,
    ColorPalette,
    ThemeElevationModeTokens,
    ThemeFocusModeTokens,
    ThemeFontSet,
} from './types';
import { THEME_TYPE_ROLES } from './types';
import { isSafeCssValue, THEME_TOKEN_KEY } from './css-safety';
import { COLOR_TOKEN_ALIASES, COLOR_TOKEN_REGISTRY, type RegisteredColorToken } from './design-token-registry';

/**
 * `generateThemeCssVariables`
 *
 * Purpose:
 * Generates the CSS variable blocks for a theme.
 */
export function generateThemeCssVariables(def: ThemeDefinition): string {
    if (!/^[a-z][a-z0-9-]*$/.test(def.name)) throw new Error('Invalid theme name');
    const light = buildPalette(def.colors);
    applyFontVars(light, def.fonts);

    applyShapeVars(light, def);
    applyAppearanceVars(light, def);

    const darkOverrides = def.colors.dark
        ? buildPalette(def.colors.dark as ColorPalette)
        : {};
    applyFontVars(darkOverrides, def.fonts?.dark);

    // Focus and elevation may differ by mode; other appearance tokens are shared.
    applyModeVars(darkOverrides, def.focus?.dark, def.elevation?.dark);

    // Shape is shared across color modes, matching the original middle tokens.
    if (Object.keys(darkOverrides).length > 0) {
        applyShapeVars(darkOverrides, def);
    }

    const lightBlock = toCssBlock(def.name, light, false);
    const darkBlock =
        Object.keys(darkOverrides).length > 0
            ? toCssBlock(def.name, darkOverrides, true)
            : '';
    return lightBlock + (darkBlock ? '\n' + darkBlock : '');
}

function applyAppearanceVars(
    target: Record<string, string>,
    def: ThemeDefinition
): void {
    const densityVars = [
        ['--app-control-height-small', def.density?.controlHeightSmall],
        ['--app-control-height-medium', def.density?.controlHeightMedium],
        ['--app-control-height-large', def.density?.controlHeightLarge],
        ['--app-space-control', def.density?.spaceControl],
        ['--app-space-section', def.density?.spaceSection],
    ] as const;
    const motionVars = [
        ['--app-motion-duration-fast', def.motion?.durationFast],
        ['--app-motion-duration-medium', def.motion?.durationMedium],
        ['--app-motion-duration-slow', def.motion?.durationSlow],
        ['--app-motion-easing-standard', def.motion?.easingStandard],
        ['--app-motion-easing-entrance', def.motion?.easingEntrance],
        ['--app-motion-easing-exit', def.motion?.easingExit],
        ['--app-motion-easing-emphasized', def.motion?.easingEmphasized],
    ] as const;
    const layout = def.layout;
    const layoutVars = [
        [
            '--app-rail-width',
            layout?.railWidth !== undefined ? `${layout.railWidth}px` : undefined,
        ],
        ['--app-fab-size', layout?.fabSize],
        ['--app-fab-radius', layout?.fabRadius],
        ['--app-nav-item-height', layout?.navItemHeight],
    ] as const;

    for (const [variable, value] of [...densityVars, ...motionVars, ...layoutVars]) {
        if (value) target[variable] = value;
    }
    applyModeVars(target, def.focus, def.elevation);
    applyTypographyVars(target, def);
}

/** Tokens that may differ between light and dark mode. */
function applyModeVars(
    target: Record<string, string>,
    focus: ThemeFocusModeTokens | undefined,
    elevation: ThemeElevationModeTokens | undefined
): void {
    for (const [variable, value] of [
        ['--md-focus-ring', focus?.ringColor],
        ['--app-focus-ring-offset', focus?.ringOffset],
        ['--md-focus-ring-inset', focus?.insetColor],
        ['--app-elevation-low', elevation?.low],
        ['--app-elevation-medium', elevation?.medium],
        ['--app-elevation-high', elevation?.high],
    ] as const) {
        if (value) target[variable] = value;
    }
}

const TYPE_FIELDS = [
    ['fontFamily', 'font'],
    ['fontSize', 'size'],
    ['lineHeight', 'line-height'],
    ['fontWeight', 'weight'],
    ['letterSpacing', 'tracking'],
] as const;

function applyTypographyVars(
    target: Record<string, string>,
    def: ThemeDefinition
): void {
    if (!def.typography) return;
    for (const role of THEME_TYPE_ROLES) {
        const style = def.typography[role];
        if (!style) continue;
        for (const [field, suffix] of TYPE_FIELDS) {
            const value = style[field];
            if (value !== undefined && value !== '') {
                target[`--app-type-${kebab(role)}-${suffix}`] = String(value);
            }
        }
    }
}

function applyShapeVars(
    target: Record<string, string>,
    def: ThemeDefinition
): void {
    const shapeVars = [
        ['--md-border-width-subtle', def.borderWidthSubtle],
        ['--md-border-width', def.borderWidth],
        ['--md-border-width-strong', def.borderWidthStrong],
        ['--md-border-radius-small', def.borderRadiusSmall],
        ['--md-border-radius', def.borderRadius],
        ['--md-border-radius-large', def.borderRadiusLarge],
        ['--app-radius-pill', def.borderRadiusPill],
    ] as const;

    for (const [variable, value] of shapeVars) {
        if (value) target[variable] = value;
    }
}

// Safe to keep unbounded: keys come from theme token names, which are finite
// and author-controlled (not user-generated runtime input).
const kebabCache = new Map<string, string>();

function kebab(str: string): string {
    let cached = kebabCache.get(str);
    if (cached) return cached;
    cached = str.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
    kebabCache.set(str, cached);
    return cached;
}

function buildPalette(colors: ColorPalette): Record<string, string> {
    const entries: Record<string, string> = {};
    for (const [key, value] of Object.entries(colors)) {
        if (key === 'dark' || !THEME_TOKEN_KEY.test(key) || !isSafeCssValue(value)) continue;
        const token = key as RegisteredColorToken;
        const varName = Object.hasOwn(COLOR_TOKEN_REGISTRY, key)
            ? COLOR_TOKEN_REGISTRY[token]
            : `--md-${kebab(key)}`;
        entries[varName] = value;
        if (!Object.hasOwn(COLOR_TOKEN_ALIASES, key)) continue;
        for (const alias of COLOR_TOKEN_ALIASES[token] ?? []) {
            entries[alias] ??= value;
        }
    }
    return entries;
}

function applyFontVars(
    target: Record<string, string>,
    fonts?: ThemeFontSet
): void {
    if (!fonts) return;
    if (fonts.sans) {
        target['--font-sans'] = fonts.sans;
    }
    if (fonts.heading) {
        target['--font-heading'] = fonts.heading;
    }
    if (fonts.mono) {
        target['--font-mono'] = fonts.mono;
    }
    if (fonts.baseSize) {
        target['--app-font-size-root'] = fonts.baseSize;
    }
    if (fonts.baseWeight) {
        target['--app-font-weight-root'] = fonts.baseWeight;
    }
}

function toCssBlock(
    themeName: string,
    vars: Record<string, string>,
    dark: boolean
): string {
    const root = `html[data-theme="${themeName}"]`;
    const selector = dark
        ? ['dark', 'dark-high-contrast', 'dark-medium-contrast']
            .flatMap(mode => [
                mode === 'dark' ? `${root}.dark` : `html.${mode}[data-theme="${themeName}"]`,
                `.${mode} ${root}`,
            ]).join(', ')
        : root;

    // Optimize string concatenation
    let css = `${selector} {\n`;
    for (const key in vars) {
        if (!/^--[a-zA-Z][a-zA-Z0-9-]*$/.test(key) || !isSafeCssValue(vars[key])) continue;
        css += `  ${key}: ${vars[key]};\n`;
    }
    css += '}';
    return css;
}
