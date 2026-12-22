import selectorParser from 'postcss-selector-parser';
import { z } from 'zod';
import { WorkspaceProfileV1Schema } from '../../../app/core/workspace-profiles/schema';
import {
    isSafeCssValue,
    THEME_TOKEN_KEY,
    themeSelectorBranches,
} from '../../../app/theme/_shared/css-safety';
import { ThemeChatEmptyStateSchema } from '../../../app/theme/_shared/chat-empty-state';
import { THEME_TYPE_ROLES, type ThemeDefinition } from '../../../app/theme/_shared/types';

// Check the raw tree before record parsing can discard special object keys.
function safeTree(value: unknown, depth = 0): boolean {
    if (depth > 64) return false;
    if (value === null || typeof value !== 'object') {
        return value === null || ['number', 'string', 'boolean'].includes(typeof value);
    }
    return (
        (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) &&
        Object.entries(value).every(
            ([key, child]) =>
                !['__proto__', 'constructor', 'prototype'].includes(key) &&
                safeTree(child, depth + 1)
        )
    );
}

const safeCss = z
    .string()
    .refine(
        (value) => isSafeCssValue(value) && !/(?:image-set|src)\s*\(/i.test(value),
        'Unsafe CSS'
    );
const selector = z.string().refine((value) => {
    if (value.includes('\\') || !themeSelectorBranches(value)) return false;
    try {
        const list = selectorParser().astSync(value);
        return list.nodes.every((node) => node.nodes.length > 0);
    } catch {
        return false;
    }
}, 'Invalid selector');
const style = z.record(z.string().regex(/^(?:--[\w-]+|[a-zA-Z][a-zA-Z0-9-]*)$/), safeCss);
const color = safeCss.refine(
    (value) =>
        /^(?:#[\da-f]{3,4}|#[\da-f]{6}(?:[\da-f]{2})?|[a-z]+|(?:rgba?|hsla?|oklch|oklab|lch|lab|color-mix)\([\w.,%# /()+-]+\)|var\(--[\w-]+(?:, *[\w.,%# /()+-]+)?\))$/i.test(
            value.trim()
        ),
    'Invalid color'
);
const token = z.string().regex(THEME_TOKEN_KEY);
const palette = z.record(token, color);
const colors = z
    .object({ primary: color, secondary: color, surface: color, dark: palette.optional() })
    .catchall(color)
    .refine((values) => Object.keys(values).every((key) => token.safeParse(key).success));
const family = safeCss.refine((value) =>
    value
        .split(',')
        .every((part) => /^(?:"[\w .-]+"|'[\w .-]+'|[\w -]+|var\(--[\w-]+\))$/.test(part.trim()))
);
const fonts = z
    .strictObject({
        sans: family,
        heading: family,
        mono: family,
        baseSize: safeCss,
        baseWeight: safeCss,
    })
    .partial();
const localAsset = z
    .string()
    .regex(/^(?:(?:\.\/|\/(?!\/))[\w.-]+(?:\/[\w.-]+)*|internal-file:\/\/[\w:-]+)$/)
    .refine((path) => !path.split('/').includes('..'), 'Use a local asset path');
const layer = z
    .strictObject({
        image: localAsset.nullable(),
        color,
        opacity: z.number().min(0).max(1),
        repeat: z.enum(['repeat', 'no-repeat', 'repeat-x', 'repeat-y']),
        size: safeCss,
        fit: z.enum(['cover', 'contain']),
    })
    .partial();
const backgrounds = z
    .strictObject({
        content: z.strictObject({ base: layer, overlay: layer }).partial(),
        sidebar: layer,
        headerGradient: layer,
        bottomNavGradient: layer,
    })
    .partial();
const chatEmptyState = ThemeChatEmptyStateSchema.refine(
    (state) =>
        !state ||
        [state, state.dark].every(
            (mode) =>
                !mode ||
                ((!mode.hero || localAsset.safeParse(mode.hero.src).success) &&
                    (!mode.accent || localAsset.safeParse(mode.accent.src).success) &&
                    (!mode.background || layer.safeParse(mode.background).success))
        )
);
const focus = z
    .strictObject({ ringColor: color, ringOffset: safeCss, insetColor: color })
    .partial();
const elevation = z.strictObject({ low: safeCss, medium: safeCss, high: safeCss }).partial();
const strings = z.record(z.string(), z.string());
const ui = z.record(z.string(), z.json());
const rule = z.strictObject({ style, class: z.string() }).partial();
const buttonProps = rule.extend({
    icon: z.string().optional(),
    'aria-label': z.string().optional(),
    activeClass: z.string().optional(),
    inactiveClass: z.string().optional(),
    variant: z.string().optional(),
    size: z.string().optional(),
    color: z.string().optional(),
    ui: ui.optional(),
    trailing: z.boolean().optional(),
    square: z.boolean().optional(),
    label: z.string().optional(),
});
const schema = z
    .strictObject({
        name: z.string().regex(/^[a-z][a-z0-9-]*$/),
        displayName: z.string(),
        description: z.string(),
        version: z.string(),
        isDefault: z.boolean(),
        colors,
        darkColors: palette,
        palette,
        borderWidthSubtle: safeCss,
        borderWidth: safeCss,
        borderWidthStrong: safeCss,
        borderRadiusSmall: safeCss,
        borderRadius: safeCss,
        borderRadiusLarge: safeCss,
        borderRadiusPill: safeCss,
        shape: z.record(token, safeCss),
        spacing: z.record(token, safeCss),
        density: z
            .strictObject({
                controlHeightSmall: safeCss,
                controlHeightMedium: safeCss,
                controlHeightLarge: safeCss,
                spaceControl: safeCss,
                spaceSection: safeCss,
            })
            .partial(),
        focus: focus.extend({ dark: focus.optional() }),
        elevation: elevation.extend({ dark: elevation.optional() }),
        motion: z
            .strictObject({
                durationFast: safeCss,
                durationMedium: safeCss,
                durationSlow: safeCss,
                easingStandard: safeCss,
                easingEntrance: safeCss,
                easingExit: safeCss,
                easingEmphasized: safeCss,
            })
            .partial(),
        typography: z.partialRecord(
            z.enum(THEME_TYPE_ROLES),
            z
                .strictObject({
                    fontFamily: safeCss,
                    fontSize: safeCss,
                    lineHeight: safeCss,
                    fontWeight: z.union([safeCss, z.number()]),
                    letterSpacing: safeCss,
                })
                .partial()
        ),
        layout: z
            .strictObject({
                railWidth: z.number(),
                fabSize: safeCss,
                fabRadius: safeCss,
                navItemHeight: safeCss,
            })
            .partial(),
        fonts: fonts.extend({ dark: fonts.optional() }),
        backgrounds: backgrounds.extend({ dark: backgrounds.optional() }),
        chatEmptyState,
        ui,
        icons: strings,
        overrides: z.record(
            z.string(),
            buttonProps.extend({
                close: buttonProps.optional(),
                searchInput: z.strictObject({ ui: ui.optional() }).optional(),
            })
        ),
        cssSelectors: z.record(selector, rule),
        stylesheets: z.array(
            z
                .string()
                .refine(
                    (path) =>
                        path.endsWith('.css') &&
                        localAsset.safeParse(path.replace(/^~\//, '/')).success
                )
        ),
        propMaps: z.strictObject({ variant: strings, size: strings, color: strings }).partial(),
        componentContractVersion: z.literal(1),
        workspaceProfiles: z.array(WorkspaceProfileV1Schema),
        recommendedWorkspaceProfileId: z.string(),
    })
    .partial()
    .required({ name: true, colors: true });

export function parseDeclarativeTheme(input: unknown): ThemeDefinition {
    if (!safeTree(input)) throw new Error('Invalid declarative theme: unsafe object');
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
        throw new Error(`Invalid declarative theme: ${z.prettifyError(parsed.error)}`);
    }
    return parsed.data;
}
