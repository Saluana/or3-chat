/**
 * @module app/theme/_shared/validate-theme
 *
 * Purpose:
 * Runtime validation for theme definitions.
 *
 * Behavior:
 * - Reports errors for missing required fields
 * - Reports warnings for suspicious values and selector patterns
 *
 * Constraints:
 * - Validation is best effort and does not guarantee semantic correctness
 *
 * Non-Goals:
 * - Automatic repair of invalid definitions
 */

import type {
    ThemeDefinition,
    ThemeBackgroundLayer,
    ThemeTypeStyle,
    ValidationError,
} from './types';
import { THEME_BEHAVIOR_PATH, THEME_COMPONENT_CONTRACT_VERSION, THEME_TYPE_ROLES } from './types';
import { ThemeChatEmptyStateSchema } from './chat-empty-state';
import { colorTokenVariable } from './design-token-registry';
import { WorkspaceProfileV1Schema } from '../../core/workspace-profiles/schema';

/**
 * `ValidationResult`
 *
 * Purpose:
 * Result structure for theme validation.
 */
export interface ValidationResult {
    valid: boolean;
    errors: ValidationError[];
    warnings: ValidationError[];
}

function diagnosticReporter(entries: ValidationError[], severity: ValidationError['severity']) {
    return (code: string, message: string, suggestion?: string) => {
        const entry: ValidationError = { severity, code, message, file: 'theme.ts' };
        if (suggestion !== undefined) entry.suggestion = suggestion;
        entries.push(entry);
    };
}

type ReportDiagnostic = ReturnType<typeof diagnosticReporter>;

/**
 * `validateThemeDefinition`
 *
 * Purpose:
 * Validates a theme definition and returns errors and warnings.
 */
export function validateThemeDefinition(
    config: ThemeDefinition
): ValidationResult {
    const errors: ValidationError[] = [];
    const warnings: ValidationError[] = [];
    const error = diagnosticReporter(errors, 'error');
    const warn = diagnosticReporter(warnings, 'warning');

    // Cast to partial for validation checks (runtime may have missing fields)
    const partialConfig = config as Partial<ThemeDefinition>;

    // Check required fields
    if (!partialConfig.name) {
        error(
            'THEME_001',
            'Theme name is required',
            'Add a "name" field with a kebab-case identifier (e.g., "nature", "cyberpunk")'
        );
    } else if (!/^[a-z][a-z0-9-]*$/.test(partialConfig.name)) {
        error(
            'THEME_002',
            `Theme name "${partialConfig.name}" must be kebab-case (lowercase letters, numbers, and hyphens only)`,
            'Use kebab-case format: "my-theme-name"'
        );
    }

    // Check colors object
    if (!partialConfig.colors || typeof partialConfig.colors !== 'object') {
        error(
            'THEME_003',
            'Colors palette is required',
            'Add a "colors" object with at least primary, secondary, and surface colors'
        );
    } else {
        // Validate required colors
        const requiredColors = ['primary', 'secondary', 'surface'];
        for (const color of requiredColors) {
            if (!config.colors[color as keyof typeof config.colors]) {
                error(
                    'THEME_004',
                    `Required color "${color}" is missing`,
                    `Add ${color}: "#hexcolor" to the colors object`
                );
            }
        }

        for (const [palette, code, label] of [
            [config.colors, 'THEME_005', 'Color'],
            [config.colors.dark, 'THEME_006', 'Dark mode color'],
        ] as const) {
            if (!palette) continue;
            for (const [key, value] of Object.entries(palette)) {
                if (code === 'THEME_005' && key === 'dark') continue;
                if (
                    typeof value === 'string' &&
                    !isValidColor(value) &&
                    !isTokenReferencingColor(value)
                ) {
                    error(
                        code,
                        `${label} "${key}" has invalid format: "${value}"`,
                        'Use a CSS color (hex, rgb(), hsl(), oklch(), ...), a token reference such as var(--md-primary), or color-mix() over colors and token references'
                    );
                }
            }
        }

        const light = colorEntries(config.colors);
        for (const [mode, palette] of [
            ['colors', light],
            ['colors.dark', { ...light, ...colorEntries(config.colors.dark) }],
        ] as const) {
            const cycle = findColorReferenceCycle(palette);
            if (cycle) {
                error(
                    'THEME_031',
                    `${mode} tokens reference each other in a cycle: ${cycle.join(' -> ')}`,
                    'Make at least one token in the cycle a literal color'
                );
            }
        }
    }

    // Validate overrides
    if (config.overrides) {
        for (const [selector, props] of Object.entries(config.overrides)) {
            // Basic selector validation
            if (!selector || selector.trim() === '') {
                error(
                    'THEME_007',
                    'Empty selector found in overrides',
                    'Remove empty selectors or provide a valid CSS selector'
                );
                continue;
            }

            // Check for invalid characters that might cause issues
            if (selector.includes('>>')) {
                warn(
                    'THEME_008',
                    `Selector "${selector}" uses Vue-specific combinators which are not supported`,
                    'Use standard CSS selectors instead'
                );
            }
            if (props.style) {
                validateStyleMap(props.style, `overrides["${selector}"].style`, error);
            }
            for (const [propName, propValue] of Object.entries(props)) {
                if (/^on[A-Z]/.test(propName) || typeof propValue === 'function') {
                    error(
                        'THEME_022',
                        `Theme overrides cannot provide event handlers (${selector}.${propName})`
                    );
                }
            }
        }
    }

    if (config.cssSelectors) {
        for (const [selector, value] of Object.entries(config.cssSelectors)) {
            if (value.style) {
                validateStyleMap(value.style, `cssSelectors["${selector}"].style`, error);
            }
        }
    }

    for (const [field, value] of [
        ['borderWidthSubtle', config.borderWidthSubtle],
        ['borderWidth', config.borderWidth],
        ['borderWidthStrong', config.borderWidthStrong],
        ['borderRadiusSmall', config.borderRadiusSmall],
        ['borderRadius', config.borderRadius],
        ['borderRadiusLarge', config.borderRadiusLarge],
        ['borderRadiusPill', config.borderRadiusPill],
    ] as const) {
        if (value !== undefined && !isSafeLength(value)) {
            error('THEME_018', `${field} must be a safe CSS length`);
        }
    }

    validateAppearanceTokens(config, error);
    const emptyState = ThemeChatEmptyStateSchema.safeParse(config.chatEmptyState);
    if (!emptyState.success) for (const issue of emptyState.error.issues) {
        errors.push({ severity: 'error', code: 'THEME_EMPTY_CHAT', file: 'theme.ts',
            message: 'chatEmptyState' + (issue.path.length ? '.' + issue.path.join('.') : '') + ': ' + issue.message });
    }

    // Validate background definitions if present
    if (config.backgrounds) {
        const repeatOptions = new Set([
            'repeat',
            'no-repeat',
            'repeat-x',
            'repeat-y',
        ]);
        const validateLayer = (
            layer: ThemeBackgroundLayer | undefined,
            location: string
        ) => {
            if (!layer) return;
            if (layer.opacity !== undefined) {
                if (layer.opacity < 0 || layer.opacity > 1) {
                    warn(
                        'THEME_011',
                        `Background layer "${location}" uses opacity ${layer.opacity}, which should be between 0 and 1`,
                        'Use a value between 0 and 1 (e.g., 0.25)'
                    );
                }
            }
            if (layer.repeat && !repeatOptions.has(layer.repeat)) {
                warn(
                    'THEME_012',
                    `Background layer "${location}" uses an unsupported repeat value "${layer.repeat}"`,
                    `Use one of: ${[...repeatOptions].join(', ')}`
                );
            }
            const fitValue = layer.fit as string | undefined;
            if (fitValue && fitValue !== 'cover' && fitValue !== 'contain') {
                warn(
                    'THEME_013',
                    `Background layer "${location}" uses an unsupported fit value "${fitValue}"`,
                    'Use either "cover" or "contain"'
                );
            }
        };

        for (const [path, slots] of [
            ['backgrounds', config.backgrounds],
            ['backgrounds.dark', config.backgrounds.dark],
        ] as const) {
            if (!slots) continue;
            validateLayer(slots.content?.base, `${path}.content.base`);
            validateLayer(slots.content?.overlay, `${path}.content.overlay`);
            validateLayer(slots.sidebar, `${path}.sidebar`);
            validateLayer(slots.headerGradient, `${path}.headerGradient`);
            validateLayer(slots.bottomNavGradient, `${path}.bottomNavGradient`);
        }
    }

    // Validate propMaps if present
    if (config.propMaps) {
        for (const [propType, mappings] of Object.entries(config.propMaps)) {
            if (typeof mappings !== 'object' || mappings === null) {
                warn(
                    'THEME_010',
                    `Invalid propMaps for "${propType}"`,
                    'PropMaps must be objects with key-value pairs'
                );
            }
        }
    }

    if (config.stylesheets !== undefined) {
        if (!Array.isArray(config.stylesheets)) {
            error(
                'THEME_014',
                'stylesheets must be an array of paths',
                'Provide stylesheets as an array, e.g. stylesheets: ["~/theme/my-theme/styles.css"]'
            );
        } else {
            for (const sheet of config.stylesheets) {
                if (typeof sheet !== 'string' || sheet.trim().length === 0) {
                    warn(
                        'THEME_015',
                        'stylesheets entries should be non-empty strings',
                        'Remove empty entries or provide a valid path string'
                    );
                } else if (
                    /^(?:[a-z]+:)?\/\//i.test(sheet.trim()) ||
                    /^(?:data|blob):/i.test(sheet.trim())
                ) {
                    error(
                        'THEME_017',
                        `External stylesheet URLs are not allowed: "${sheet}"`,
                        'Package CSS as a local theme asset.'
                    );
                }
            }
        }
    }

    if (
        config.isDefault !== undefined &&
        typeof config.isDefault !== 'boolean'
    ) {
        warn(
            'THEME_016',
            'isDefault should be a boolean',
            'Set isDefault to true or false, or omit the property'
        );
    }

    const bundledProfileIds = new Set<string>();
    if (config.workspaceProfiles !== undefined) {
        if (!Array.isArray(config.workspaceProfiles)) {
            error('THEME_023', 'workspaceProfiles must be an array');
        } else {
            for (const [index, profile] of config.workspaceProfiles.entries()) {
                const parsed = WorkspaceProfileV1Schema.safeParse(profile);
                if (!parsed.success) {
                    error(
                        'THEME_023',
                        `Invalid workspace profile at index ${index}: ${parsed.error.issues[0]?.message ?? 'invalid profile'}`
                    );
                    continue;
                }
                if (bundledProfileIds.has(parsed.data.id)) {
                    error(
                        'THEME_023',
                        `Duplicate bundled workspace profile id "${parsed.data.id}"`
                    );
                }
                bundledProfileIds.add(parsed.data.id);
            }
        }
    }
    if (
        config.recommendedWorkspaceProfileId !== undefined &&
        !bundledProfileIds.has(config.recommendedWorkspaceProfileId)
    ) {
        error(
            'THEME_024',
            'recommendedWorkspaceProfileId must reference a bundled workspace profile'
        );
    }

    if (config.customComponents && Object.keys(config.customComponents).length > 0) {
        if (config.componentContractVersion === undefined) {
            warn(
                'THEME_020',
                'Trusted custom components should declare componentContractVersion',
                `Set componentContractVersion: ${THEME_COMPONENT_CONTRACT_VERSION} after running the component conformance tests.`
            );
        } else if ((config.componentContractVersion as unknown) !== THEME_COMPONENT_CONTRACT_VERSION) {
            error(
                'THEME_021',
                `Unsupported component contract version ${config.componentContractVersion}; runtime requires ${THEME_COMPONENT_CONTRACT_VERSION}`
            );
        }
    }

    if (config.behavior !== undefined && !THEME_BEHAVIOR_PATH.test(config.behavior)) {
        error(
            'THEME_032',
            `behavior must be "./behavior.ts" or "./behavior/<name>.ts" (got "${config.behavior}")`
        );
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
    };
}

function validateAppearanceTokens(
    config: ThemeDefinition,
    error: ReportDiagnostic
): void {
    for (const [field, value] of [
        ['density.controlHeightSmall', config.density?.controlHeightSmall],
        ['density.controlHeightMedium', config.density?.controlHeightMedium],
        ['density.controlHeightLarge', config.density?.controlHeightLarge],
        ['density.spaceControl', config.density?.spaceControl],
        ['density.spaceSection', config.density?.spaceSection],
        ['layout.fabSize', config.layout?.fabSize],
        ['layout.fabRadius', config.layout?.fabRadius],
        ['layout.navItemHeight', config.layout?.navItemHeight],
    ] as const) {
        if (value !== undefined && !isSafeLength(value)) {
            error('THEME_025', `${field} must be a safe CSS length`);
        }
    }

    const railWidth = config.layout?.railWidth;
    if (
        railWidth !== undefined &&
        (!Number.isInteger(railWidth) || railWidth < 48 || railWidth > 120)
    ) {
        error('THEME_025', 'layout.railWidth must be a whole number of pixels from 48 to 120');
    }

    for (const [mode, focus] of [
        ['focus', config.focus],
        ['focus.dark', config.focus?.dark],
    ] as const) {
        const offset = focus?.ringOffset;
        if (offset !== undefined && !isFocusOffset(offset)) {
            error(
                'THEME_025',
                `${mode}.ringOffset must be a length from -4px to 8px (negative values draw the ring inside the control)`
            );
        }
        for (const key of ['ringColor', 'insetColor'] as const) {
            const color = focus?.[key];
            if (color !== undefined && !isValidColor(color) && !isSafeCssReference(color)) {
                error('THEME_026', `${mode}.${key} must be a safe CSS color or token reference`);
            }
        }
    }

    for (const [field, value] of [
        ['motion.durationFast', config.motion?.durationFast],
        ['motion.durationMedium', config.motion?.durationMedium],
        ['motion.durationSlow', config.motion?.durationSlow],
    ] as const) {
        if (value !== undefined && !/^(?:0|\d*\.?\d+(?:ms|s))$/.test(value.trim())) {
            error('THEME_027', `${field} must be a safe CSS duration`);
        }
    }

    for (const key of [
        'easingStandard',
        'easingEntrance',
        'easingExit',
        'easingEmphasized',
    ] as const) {
        const easing = config.motion?.[key];
        if (easing !== undefined && !isSafeCssValue(easing)) {
            error('THEME_028', `motion.${key} must be a safe CSS timing function`);
        }
    }

    for (const [mode, elevation] of [
        ['elevation', config.elevation],
        ['elevation.dark', config.elevation?.dark],
    ] as const) {
        for (const level of ['low', 'medium', 'high'] as const) {
            const value = elevation?.[level];
            if (value !== undefined && !isSafeCssValue(value)) {
                error('THEME_029', `${mode}.${level} must be a safe CSS shadow stack`);
            }
        }
    }

    const typeStyles: Record<string, ThemeTypeStyle | null | undefined> = config.typography ?? {};
    for (const [role, style] of Object.entries(typeStyles)) {
        if (!(THEME_TYPE_ROLES as readonly string[]).includes(role)) {
            error('THEME_030', `typography.${role} is not a known type role (${THEME_TYPE_ROLES.join(', ')})`);
            continue;
        }
        if (!style) continue;
        for (const key of ['fontSize', 'letterSpacing'] as const) {
            const value = style[key];
            if (value !== undefined && !isSafeLength(value, { allowNegative: key === 'letterSpacing' })) {
                error('THEME_030', `typography.${role}.${key} must be a safe CSS length`);
            }
        }
        if (style.lineHeight !== undefined && !/^(?:\d*\.?\d+(?:px|rem|em|%)?|normal)$/.test(style.lineHeight.trim())) {
            error('THEME_030', `typography.${role}.lineHeight must be a number, length or "normal"`);
        }
        if (style.fontWeight !== undefined && !/^(?:[1-9]00|normal|bold)$/.test(String(style.fontWeight).trim())) {
            error('THEME_030', `typography.${role}.fontWeight must be 100-900, normal or bold`);
        }
        if (style.fontFamily !== undefined && !isSafeCssValue(style.fontFamily)) {
            error('THEME_030', `typography.${role}.fontFamily must be a safe font stack`);
        }
    }
}

/**
 * A palette value derived from other tokens: `var(--token[, fallback])` or
 * `color-mix(in <space>, <color> [p%], <color> [p%])`, where each color is a
 * literal or a token reference. Resolved by the browser, so user edits to the
 * referenced tokens flow through.
 */
function isTokenReferencingColor(value: string): boolean {
    const trimmed = value.trim();
    if (!isSafeCssValue(trimmed)) return false;
    if (isSafeCssReference(trimmed)) return true;
    const mix = /^color-mix\(\s*in\s+[a-z-]+(?:\s+(?:shorter|longer|increasing|decreasing)\s+hue)?\s*,(.*)\)$/is.exec(trimmed);
    if (!mix) return false;
    const args = splitTopLevel(mix[1] ?? '', ',');
    if (args.length !== 2) return false;
    return args.every((arg) => {
        const color = arg.trim().replace(/\s+\d*\.?\d+%$/, '').replace(/^\d*\.?\d+%\s+/, '').trim();
        return isValidColor(color) || isTokenReferencingColor(color);
    });
}

function splitTopLevel(value: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const char of value) {
        if (char === '(') depth += 1;
        if (char === ')') depth -= 1;
        if (char === separator && depth === 0) {
            parts.push(current);
            current = '';
        } else {
            current += char;
        }
    }
    parts.push(current);
    return parts;
}

function colorEntries(palette: object | undefined): Record<string, string> {
    const entries: Record<string, string> = {};
    for (const [key, value] of Object.entries(palette ?? {})) {
        if (key !== 'dark' && typeof value === 'string') entries[key] = value;
    }
    return entries;
}

/** Returns a cycle of CSS variables if palette tokens reference each other circularly. */
function findColorReferenceCycle(palette: Record<string, string>): string[] | null {
    const graph = new Map<string, string[]>();
    for (const [key, value] of Object.entries(palette)) {
        graph.set(
            colorTokenVariable(key),
            [...value.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((match) => match[1]!)
        );
    }
    const state = new Map<string, 'visiting' | 'done'>();
    const stack: string[] = [];
    const visit = (node: string): string[] | null => {
        if (state.get(node) === 'done' || !graph.has(node)) return null;
        if (state.get(node) === 'visiting') return [...stack.slice(stack.indexOf(node)), node];
        state.set(node, 'visiting');
        stack.push(node);
        for (const next of graph.get(node) ?? []) {
            const cycle = visit(next);
            if (cycle) return cycle;
        }
        stack.pop();
        state.set(node, 'done');
        return null;
    };
    for (const node of graph.keys()) {
        const cycle = visit(node);
        if (cycle) return cycle;
    }
    return null;
}

/** Focus offsets may be negative (inside the control), within a small range. */
function isFocusOffset(value: string): boolean {
    const match = /^(-?)(\d*\.?\d+)px$/.exec(value.trim());
    if (!match) return isSafeLength(value);
    const px = Number(match[2]) * (match[1] ? -1 : 1);
    return px >= -4 && px <= 8;
}

function isSafeLength(value: string, options: { allowNegative?: boolean } = {}): boolean {
    const sign = options.allowNegative ? '-?' : '';
    return new RegExp(`^(?:0|${sign}\\d*\\.?\\d+(?:px|rem|em|%))$`).test(value.trim());
}

function isSafeCssReference(value: string): boolean {
    return /^var\(--[a-z0-9-]+(?:\s*,\s*[^;{}]+)?\)$/i.test(value.trim());
}

function isSafeCssValue(value: string): boolean {
    return (
        value.trim().length > 0 &&
        !/[;{}]|@import|expression\s*\(|javascript:|url\s*\(/i.test(value)
    );
}

function validateStyleMap(
    style: Record<string, string>,
    location: string,
    error: ReportDiagnostic
): void {
    for (const [property, value] of Object.entries(style)) {
        if (
            !/^(?:--[a-z0-9-]+|[a-z][a-zA-Z0-9-]*)$/.test(property) ||
            /[;{}]|@import|expression\s*\(|javascript:|url\s*\(\s*['"]?(?:https?:|\/\/|data:|blob:)/i.test(value)
        ) {
            error(
                'THEME_019',
                `Unsafe CSS declaration at ${location}.${property}`,
                'Use a single local, declaration-only CSS value.'
            );
        }
    }
}

/**
 * Check if a string is a valid CSS color
 * Note: This is a basic validation that covers common formats.
 * For production use, consider using a dedicated CSS color parsing library.
 */
function isValidColor(color: string): boolean {
    const trimmed = color.trim();
    const css = (globalThis as {
        CSS?: { supports?: (property: string, value: string) => boolean };
    }).CSS;

    // CSS.supports() accepts any value containing var(), so token references
    // are checked structurally by isTokenReferencingColor() instead.
    if (
        typeof css?.supports === 'function' &&
        !/\bvar\(/i.test(trimmed) &&
        css.supports('color', trimmed)
    ) {
        return true;
    }

    // Hex colors: #rgb, #rrggbb, #rrggbbaa, #rgba
    if (
        /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(
            trimmed
        )
    ) {
        return true;
    }

    // RGB/RGBA with proper format validation
    // Matches: rgb(0, 0, 0), rgba(0, 0, 0, 0.5), rgb(0 0 0), rgb(0 0 0 / 50%)
    if (
        /^rgba?\s*\(\s*[\d.%]+\s*[,\s]\s*[\d.%]+\s*[,\s]\s*[\d.%]+\s*(?:[,/]\s*[\d.%]+)?\s*\)$/i.test(
            trimmed
        )
    ) {
        return true;
    }

    // HSL/HSLA with proper format validation
    // Matches: hsl(0, 0%, 0%), hsla(0, 0%, 0%, 0.5), hsl(0 0% 0%), hsl(0 0% 0% / 50%)
    if (
        /^hsla?\s*\(\s*[\d.]+(?:deg|grad|rad|turn)?\s*[,\s]\s*[\d.%]+\s*[,\s]\s*[\d.%]+\s*(?:[,/]\s*[\d.%]+)?\s*\)$/i.test(
            trimmed
        )
    ) {
        return true;
    }

    // CSS color keywords (comprehensive list of common keywords)
    const keywords = [
        'transparent',
        'currentcolor',
        'inherit',
        'initial',
        'unset',
        'black',
        'white',
        'red',
        'green',
        'blue',
        'yellow',
        'cyan',
        'magenta',
        'gray',
        'grey',
        'silver',
        'maroon',
        'olive',
        'lime',
        'aqua',
        'teal',
        'navy',
        'fuchsia',
        'purple',
        'orange',
        'pink',
        'brown',
    ];
    return keywords.includes(trimmed.toLowerCase());
}
