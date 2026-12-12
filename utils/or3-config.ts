import { z } from 'zod';
import type {
    Or3Config,
    Or3ConfigOptions,
    ResolvedOr3Config,
} from '../types/or3-config';
import { createDefaultOr3Config } from '../shared/config/app-defaults';

export const DEFAULT_OR3_CONFIG = createDefaultOr3Config();

// ─────────────────────────────────────────────────────────────────────────────
// Zod Schema
// ─────────────────────────────────────────────────────────────────────────────

// Resolve only declared keys in schema order. Read defaults at parse time so
// callers can customize DEFAULT_OR3_CONFIG before validating a config.
function section<Shape extends z.ZodRawShape, Defaults extends {
    [Key in keyof Shape]: z.output<Shape[Key]>;
}>(shape: Shape, defaults: () => Defaults) {
    const keys = Object.keys(shape) as Array<keyof Shape & string>;
    return z.object(shape).optional().transform((input) => {
        const values: Record<string, unknown> | undefined = input;
        const fallback = defaults();
        return Object.fromEntries(
            keys.map((key) => [key, values?.[key] ?? fallback[key]])
        ) as Defaults;
    });
}

const optionalBoolean = z.boolean().optional();
const optionalString = z.string().optional();
const featureToggle = { enabled: optionalBoolean };
const positiveInteger = z.number().int().positive();

const or3ConfigSchema = z
    .object({
        site: section({
            name: z.string().min(1).optional(),
            description: optionalString,
            logoUrl: optionalString,
            faviconUrl: optionalString,
            defaultTheme: optionalString,
            disabledThemes: z.array(z.string()).optional(),
        }, () => DEFAULT_OR3_CONFIG.site),
        features: section({
            workflows: section({
                enabled: optionalBoolean,
                editor: optionalBoolean,
                slashCommands: optionalBoolean,
                execution: optionalBoolean,
            }, () => DEFAULT_OR3_CONFIG.features.workflows),
            documents: section(featureToggle, () => DEFAULT_OR3_CONFIG.features.documents),
            backup: section(featureToggle, () => DEFAULT_OR3_CONFIG.features.backup),
            mentions: section({
                enabled: optionalBoolean,
                documents: optionalBoolean,
                conversations: optionalBoolean,
            }, () => DEFAULT_OR3_CONFIG.features.mentions),
            dashboard: section(featureToggle, () => DEFAULT_OR3_CONFIG.features.dashboard),
            workspaceTabs: section(featureToggle, () => DEFAULT_OR3_CONFIG.features.workspaceTabs),
            shop: section(featureToggle, () => DEFAULT_OR3_CONFIG.features.shop),
        }, () => DEFAULT_OR3_CONFIG.features),
        limits: section({
            maxFileSizeBytes: positiveInteger.optional(),
            maxCloudFileSizeBytes: positiveInteger.optional(),
            maxFilesPerMessage: z.number().int().min(1).optional(),
            localStorageQuotaMB: positiveInteger.nullable().optional(),
        }, () => DEFAULT_OR3_CONFIG.limits),
        ui: section({
            defaultPaneCount: z.number().int().min(1).max(4).optional(),
            maxPanes: z.number().int().min(1).max(8).optional(),
            sidebarCollapsedByDefault: optionalBoolean,
        }, () => DEFAULT_OR3_CONFIG.ui),
        extensions: z
            .object({
                plugins: z
                    .object({
                        modules: z.array(z.string().min(1)).optional(),
                        defaultEnabled: z.array(z.string().min(1)).optional(),
                    })
                    .optional(),
            })
            .catchall(z.unknown())
            .optional()
            .transform((val) => ({
                ...(val ?? {}),
                plugins: {
                    modules:
                        val?.plugins?.modules ??
                        ((DEFAULT_OR3_CONFIG.extensions as { plugins?: { modules?: string[] } }).plugins
                            ?.modules ?? []),
                    defaultEnabled:
                        val?.plugins?.defaultEnabled ??
                        ((DEFAULT_OR3_CONFIG.extensions as { plugins?: { defaultEnabled?: string[] } }).plugins
                            ?.defaultEnabled ?? []),
                },
            })),
        legal: section({
            termsUrl: z.string().url().or(z.literal('')).optional(),
            privacyUrl: z.string().url().or(z.literal('')).optional(),
        }, () => DEFAULT_OR3_CONFIG.legal),
    })
    .passthrough();

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const formatConfigErrors = (errors: string[]): string => {
    const heading = '[or3-config] Configuration validation failed:';
    return `${heading}\n${errors.map((err) => `- ${err}`).join('\n')}`;
};

function validateConfig(config: unknown): ResolvedOr3Config {
    const parsed = or3ConfigSchema.safeParse(config);
    if (!parsed.success) {
        const errors = parsed.error.issues.map((issue) =>
            issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message
        );
        throw new Error(formatConfigErrors(errors));
    }
    return parsed.data as ResolvedOr3Config;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Define and validate an OR3 configuration object.
 *
 * @param config - Partial configuration object with user overrides
 * @param options - Validation options (strict mode, etc.)
 * @returns Fully resolved configuration with defaults applied
 *
 * @example
 * ```ts
 * export const or3Config = defineOr3Config({
 *     site: { name: 'My Chat App' },
 *     features: { workflows: { editor: false } },
 * });
 * ```
 */
export function defineOr3Config(
    config: Partial<Or3Config> = {},
    _options: Or3ConfigOptions = {}
): ResolvedOr3Config {
    return validateConfig(config);
}

export function withOr3Plugins(
    config: Partial<Or3Config>,
    plugins: {
        modules?: string[];
        defaultEnabled?: string[];
    }
): Partial<Or3Config> {
    return {
        ...config,
        extensions: {
            ...(config.extensions ?? {}),
            plugins: {
                modules: plugins.modules ?? config.extensions?.plugins?.modules,
                defaultEnabled:
                    plugins.defaultEnabled ?? config.extensions?.plugins?.defaultEnabled,
            },
        },
    };
}
