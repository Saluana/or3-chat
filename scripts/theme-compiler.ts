/**
 * Refined Theme System - Theme Compiler
 *
 * This module compiles theme definitions into optimized runtime configurations.
 * It handles CSS variable generation, selector parsing, specificity calculation,
 * and type generation.
 */

import type {
    ThemeDefinition,
    CompiledTheme,
    CompiledOverride,
    ThemeCompilationResult,
    CompilationResult,
    ValidationError,
} from '../app/theme/_shared/types';
import { validateThemeDefinition } from '../app/theme/_shared/validate-theme';
import { KNOWN_THEME_CONTEXTS } from '../app/theme/_shared/contexts';
import { DEFAULT_ICONS } from '../app/config/icon-tokens';
import { compileThemeDefinition } from '../app/theme/_shared/compile-theme';
import {
    discoverThemeSourceFiles,
    importThemeSourceModule,
} from './theme-discovery';
import { basename, dirname, join } from 'node:path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { flattenThemeIcons } from '../app/theme/_shared/icon-map';
import { readThemeSwatch } from '../app/core/theme/theme-swatch';

async function writeGenerated(path: string, content: string) {
    await mkdir(dirname(path), { recursive: true });
    const previous = await readFile(path, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (previous === content) return;
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, content, { flag: 'wx' });
        await rename(temporary, path);
    } finally {
        await rm(temporary, { force: true });
    }
}

/**
 * Theme Compiler
 *
 * Transforms theme definitions into optimized runtime configs
 */
export class ThemeCompiler {
    private knownContexts = [...KNOWN_THEME_CONTEXTS];

    constructor(private readonly generatedOutputRoot = process.cwd()) {}

    /**
     * Compile all themes in the app/theme directory
     */
    async compileAll(): Promise<CompilationResult> {
        const themes = await discoverThemeSourceFiles();
        const results: ThemeCompilationResult[] = [];

        for (const themePath of themes) {
            try {
                const result = await this.compileTheme(themePath);
                results.push(result);
            } catch (error) {
                console.error(
                    `[theme-compiler] Failed to compile theme at ${themePath}:`,
                    error
                );
                results.push({
                    name: themePath,
                    dirName: basename(dirname(themePath)),
                    theme: {} as CompiledTheme,
                    errors: [
                        {
                            severity: 'error',
                            code: 'COMPILER_001',
                            message: `Failed to compile theme: ${error}`,
                            file: themePath,
                        },
                    ],
                    warnings: [],
                    success: false,
                });
            }
        }

        const owners = new Map<string, ThemeCompilationResult>();
        for (const result of results) {
            if (!result.success) continue;
            const claim = (key: string, code: string) => {
                const first = owners.get(key);
                if (!first) {
                    owners.set(key, result);
                    return;
                }
                const message = `Duplicate ${key} in ${first.dirName} and ${result.dirName}`;
                for (const conflict of new Set([first, result])) {
                    conflict.success = false;
                    conflict.errors.push({
                        severity: 'error', code, message,
                        file: `app/theme/${conflict.dirName}/theme.ts`,
                    });
                }
            };
            claim(`theme name "${result.name}"`, 'COMPILER_005');
            if (result.theme.isDefault) claim('isDefault: true', 'COMPILER_006');
            for (const profile of result.theme.workspaceProfiles ?? []) {
                claim(`bundled workspace profile id "${profile.id}"`, 'COMPILER_007');
            }
        }

        if (results.length && results.every((r) => r.success)) {
            await this.generateTypes(results);
            await this.generateMetadataManifest(results);
        }

        const totalErrors = results.reduce(
            (sum, r) => sum + r.errors.length,
            0
        );
        const totalWarnings = results.reduce(
            (sum, r) => sum + r.warnings.length,
            0
        );

        return {
            themes: results,
            success: results.every((r) => r.success),
            totalErrors,
            totalWarnings,
        };
    }

    /**
     * Compile a single theme
     */
    private async compileTheme(
        themePath: string
    ): Promise<ThemeCompilationResult> {
        const themeDir = dirname(themePath);
        const dirName = basename(themeDir);
        // Extension themes (and some core themes) import via Nuxt `~` aliases.
        // Plain dynamic import() cannot resolve those outside Vite.
        const themeModule = await importThemeSourceModule<
            { default?: ThemeDefinition } & Record<string, unknown>
        >(themePath);
        const definition: ThemeDefinition = themeModule.default ??
            (themeModule as unknown as ThemeDefinition);

        const errors: ValidationError[] = [];
        const warnings: ValidationError[] = [];

        // Validate structure
        const validation = validateThemeDefinition(definition);
        errors.push(...validation.errors);
        warnings.push(...validation.warnings);

        if (!validation.valid) {
            return {
                name: definition.name || 'unknown',
                dirName,
                theme: {} as CompiledTheme,
                errors,
                warnings,
                success: false,
            };
        }

        // Load and validate icons.config.ts if present
        const { existsSync } = await import('fs');
        const iconConfigPath = join(themeDir, 'icons.config.ts');
        let themeIcons: Record<string, string> | undefined;

        if (existsSync(iconConfigPath)) {
            try {
                const iconModule = await importThemeSourceModule<
                    { default?: Record<string, unknown> } & Record<string, unknown>
                >(iconConfigPath);
                const icons = iconModule.default || iconModule;

                // Validate icon tokens
                const validTokens = new Set(Object.keys(DEFAULT_ICONS));
                const invalidTokens: string[] = [];

                const flattenedIcons = flattenThemeIcons(icons);

                for (const token of Object.keys(flattenedIcons)) {
                    if (!validTokens.has(token)) {
                        invalidTokens.push(token);
                    }
                }

                if (invalidTokens.length > 0) {
                    warnings.push({
                        severity: 'warning',
                        code: 'COMPILER_003',
                        message: `Invalid icon tokens found: ${invalidTokens.join(
                            ', '
                        )}`,
                        file: iconConfigPath,
                        suggestion:
                            'Check app/config/icon-tokens.ts for valid tokens',
                    });
                }

                themeIcons = flattenedIcons;
            } catch (e) {
                errors.push({
                    severity: 'error',
                    code: 'COMPILER_004',
                    message: `Failed to load icons.config.ts: ${e}`,
                    file: iconConfigPath,
                });
            }
        }

        const compiledTheme = compileThemeDefinition(definition, {
            icons: themeIcons,
        });
        this.validateSelectors(compiledTheme.overrides, warnings);

        return {
            name: definition.name,
            dirName,
            theme: compiledTheme,
            errors,
            warnings,
            success: errors.length === 0,
        };
    }

    /**
     * Validate compiled selectors
     */
    private validateSelectors(
        overrides: CompiledOverride[],
        warnings: ValidationError[]
    ): void {
        // Check for potential conflicts
        const selectorMap = new Map<string, CompiledOverride[]>();

        for (const override of overrides) {
            const key = `${override.component}:${override.context || ''}:${
                override.identifier || ''
            }:${override.state || ''}:${JSON.stringify(override.attributes ?? [])}`;
            const existing = selectorMap.get(key) || [];
            existing.push(override);
            selectorMap.set(key, existing);
        }

        // Warn about exact duplicates
        for (const [key, matches] of selectorMap.entries()) {
            if (matches.length > 1) {
                const selectors = matches.map((m) => m.selector).join(', ');
                warnings.push({
                    severity: 'warning',
                    code: 'COMPILER_002',
                    message: `Multiple overrides match "${key}": ${selectors}`,
                    file: 'theme.ts',
                    suggestion:
                        'Consider consolidating or adjusting specificity',
                });
            }
        }
    }

    /**
     * Generate TypeScript type definitions
     */
    private async generateTypes(
        results: ThemeCompilationResult[]
    ): Promise<void> {
        const identifiers = new Set<string>();
        const themeNames = new Set<string>();
        const contexts = new Set<string>();

        for (const result of results) {
            themeNames.add(result.name);

            for (const override of result.theme.overrides) {
                if (override.identifier) {
                    identifiers.add(override.identifier);
                }
                if (override.context) {
                    contexts.add(override.context);
                }
            }
        }

        // Add known contexts
        for (const ctx of this.knownContexts) {
            contexts.add(ctx);
        }

        const typeFile = `/**
 * Auto-generated by theme compiler
 * Do not edit manually - changes will be overwritten
 */

/**
 * Available theme names
 */
export type ThemeName = ${
            Array.from(themeNames).length > 0
                ? Array.from(themeNames).sort()
                      .map((n) => `'${n}'`)
                      .join(' | ')
                : 'string'
        };

/**
 * Available theme identifiers for v-theme directive
 */
export type ThemeIdentifier = ${
            Array.from(identifiers).length > 0
                ? Array.from(identifiers).sort()
                      .map((id) => `'${id}'`)
                      .join(' | ')
                : 'string'
        };

/**
 * Available context names
 */
export type ThemeContext = ${
            Array.from(contexts).length > 0
                ? Array.from(contexts).sort()
                      .map((ctx) => `'${ctx}'`)
                      .join(' | ')
                : 'string'
        };

/**
 * Theme directive value
 */
export interface ThemeDirective {
    /** Theme identifier */
    identifier?: ThemeIdentifier;
    
    /** Theme name to use */
    theme?: ThemeName;
    
    /** Context override */
    context?: ThemeContext;
}

/**
 * String shorthand for theme directive (just the identifier)
 */
export type ThemeDirectiveValue = ThemeIdentifier | ThemeDirective;
`;

        const typesDir = join(this.generatedOutputRoot, 'types');
        const typesPath = join(typesDir, 'theme-generated.d.ts');
        await writeGenerated(typesPath, typeFile);

        console.log(`[theme-compiler] Generated types at ${typesPath}`);
        console.log(`[theme-compiler] - ${themeNames.size} themes`);
        console.log(`[theme-compiler] - ${identifiers.size} identifiers`);
        console.log(`[theme-compiler] - ${contexts.size} contexts`);
    }

    /** Generate lightweight metadata consumed before any theme module is imported. */
    private async generateMetadataManifest(
        results: ThemeCompilationResult[]
    ): Promise<void> {
        const metadata = results
            .map((result) => ({
                name: result.name,
                dirName: result.dirName ?? result.name,
                displayName: result.theme.displayName,
                description: result.theme.description,
                swatches: {
                    light: readThemeSwatch(result.theme.cssVariables, 'light'),
                    dark: readThemeSwatch(result.theme.cssVariables, 'dark'),
                },
                isDefault: Boolean(result.theme.isDefault),
                stylesheets: result.theme.stylesheets ?? [],
                hasCssSelectorStyles: Boolean(result.theme.hasStyleSelectors),
                workspaceProfiles: result.theme.workspaceProfiles,
                recommendedWorkspaceProfileId: result.theme.recommendedWorkspaceProfileId,
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
        const source = `/** Auto-generated metadata-only theme manifest. Do not edit manually. */
import type { ThemeSwatches } from '../../core/theme/theme-swatch';
import type { WorkspaceProfileV1 } from '../../core/workspace-profiles/schema';

export interface GeneratedThemeMetadata {
    name: string;
    dirName: string;
    displayName?: string;
    description?: string;
    swatches?: ThemeSwatches;
    isDefault: boolean;
    stylesheets: readonly string[];
    hasCssSelectorStyles: boolean;
    workspaceProfiles?: readonly WorkspaceProfileV1[];
    recommendedWorkspaceProfileId?: string;
}

export const GENERATED_THEME_METADATA: readonly GeneratedThemeMetadata[] = ${JSON.stringify(metadata, null, 4)} as const;
`;
        const outputPath = join(
            this.generatedOutputRoot,
            'app/theme/_shared/theme-manifest.generated.ts'
        );
        await writeGenerated(outputPath, source);
    }
}
