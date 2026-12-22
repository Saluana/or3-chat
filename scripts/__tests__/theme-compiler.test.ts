/**
 * Unit tests for ThemeCompiler
 * Tests generated tooling artifacts; shared compilation is covered at its owner.
 */

import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as discovery from '../theme-discovery';
import { ThemeCompiler } from '../theme-compiler';
describe('ThemeCompiler', () => {
    it.each([
        ['duplicate name', 'COMPILER_005'],
        ['multiple defaults', 'COMPILER_006'],
        ['shared profile', 'COMPILER_007'],
        ['invalid theme', 'INVALID'],
    ])('rejects %s without replacing either generated file', async (scenario, code) => {
        const root = await mkdtemp(join(tmpdir(), 'theme-conflict-'));
        const compiler = new ThemeCompiler(root);
        const discover = vi.spyOn(discovery, 'discoverThemeSourceFiles')
            .mockResolvedValue(['first', 'second', 'other']);
        const compile = vi.spyOn(compiler as any, 'compileTheme').mockImplementation(async (...args) => {
            const dirName = String(args[0]);
            const conflict = dirName !== 'other';
            const invalid = scenario === 'invalid theme' && dirName === 'second';
            return {
                name: scenario === 'duplicate name' && conflict ? 'same' : dirName,
                dirName, success: !invalid, errors: invalid ? [{ code }] : [], warnings: [],
                theme: {
                    isDefault: scenario === 'multiple defaults' && conflict,
                    workspaceProfiles: scenario === 'shared profile' && conflict ? [{ id: 'shared' }] : [],
                    cssVariables: '', overrides: [],
                },
            };
        });
        try {
            const result = await compiler.compileAll();
            expect(result.success).toBe(false);
            expect(result.themes.filter(t => t.errors.some(e => e.code === code)))
                .toHaveLength(code === 'INVALID' ? 1 : 2);
            for (const path of ['types/theme-generated.d.ts', 'app/theme/_shared/theme-manifest.generated.ts']) {
                await expect(readFile(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' });
            }
        } finally {
            discover.mockRestore();
            compile.mockRestore();
            await rm(root, { recursive: true, force: true });
        }
    });

    describe('type generation', () => {
        it('generates theme and identifier unions in an isolated directory', async () => {
            const outputRoot = await mkdtemp(
                join(tmpdir(), 'or3-theme-compiler-')
            );
            const isolatedCompiler = new ThemeCompiler(outputRoot);
            const results = [
                {
                    name: 'theme1',
                    theme: {
                        name: 'theme1',
                        overrides: [
                            {
                                identifier: 'chat.send',
                                component: 'button',
                            },
                        ],
                    } as any,
                    errors: [],
                    warnings: [],
                    success: true,
                },
                {
                    name: 'theme2',
                    theme: { name: 'theme2', overrides: [] } as any,
                    errors: [],
                    warnings: [],
                    success: true,
                },
            ];

            try {
                await (isolatedCompiler as any).generateTypes(results);
                const generated = await readFile(
                    join(outputRoot, 'types/theme-generated.d.ts'),
                    'utf8'
                );

                expect(generated).toContain(
                    "export type ThemeName = 'theme1' | 'theme2'"
                );
                expect(generated).toContain(
                    "export type ThemeIdentifier = 'chat.send'"
                );
            } finally {
                await rm(outputRoot, { recursive: true, force: true });
            }
        });
    });

    describe('metadata generation', () => {
        it('keeps the source directory separate from the public theme name', async () => {
            const outputRoot = await mkdtemp(
                join(tmpdir(), 'or3-theme-metadata-')
            );
            const isolatedCompiler = new ThemeCompiler(outputRoot);
            const results = [
                {
                    name: 'public-theme-name',
                    dirName: 'installed-theme-directory',
                    theme: {
                        name: 'public-theme-name',
                        displayName: 'Public Theme',
                        cssVariables: ':root { --md-surface: white; --md-primary: blue; } .dark { --md-surface: black; --md-primary: red; }',
                        overrides: [],
                    } as any,
                    errors: [],
                    warnings: [],
                    success: true,
                },
            ];

            try {
                await (isolatedCompiler as any).generateMetadataManifest(results);
                const generated = await readFile(
                    join(
                        outputRoot,
                        'app/theme/_shared/theme-manifest.generated.ts'
                    ),
                    'utf8'
                );

                const json = generated.split(' = ')[1]!.split(' as const;')[0]!;
                expect(JSON.parse(json)[0]).toMatchObject({
                    name: 'public-theme-name',
                    dirName: 'installed-theme-directory',
                    swatches: {
                        light: { surface: 'white', accents: ['blue'] },
                        dark: { surface: 'black', accents: ['red'] },
                    },
                });
            } finally {
                await rm(outputRoot, { recursive: true, force: true });
            }
        });
    });
});
