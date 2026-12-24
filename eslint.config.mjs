// eslint.config.mjs
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import { existsSync } from 'node:fs';

const nuxtProjects = [
    './.nuxt/tsconfig.app.json',
    './.nuxt/tsconfig.server.json',
    './.nuxt/tsconfig.shared.json',
    './.nuxt/tsconfig.node.json',
];

// Indexed collections can be sparse at runtime. Preserve that uncertainty in
// lint's type analysis so valid bounds checks are not reported as redundant.
const existingProjects = nuxtProjects
    .filter((path) => existsSync(new URL(path, import.meta.url)))
    .map((path) => path.replace('./.nuxt/tsconfig.', './tsconfig.eslint.'));
const lintProject = './tsconfig.eslint.json';
const auditProject = './tsconfig.eslint.audit.json';

export default [
    {
        // Only lint TypeScript files (not Vue - Vue files need vue-eslint-parser)
        files: ['**/*.ts', '**/*.tsx'],
        languageOptions: {
            parser: tsParser,
            parserOptions: {
                project: existingProjects.length
                    ? [...existingProjects, './tsconfig.eslint.hosted-billing.json', lintProject, auditProject]
                    : [lintProject, auditProject],
                tsconfigRootDir: import.meta.dirname,
            },
        },
        plugins: {
            '@typescript-eslint': tsPlugin,
        },
        rules: {
            // Only these 3 rules enabled
            '@typescript-eslint/no-explicit-any': 'warn',
            '@typescript-eslint/no-unsafe-assignment': 'error',
            '@typescript-eslint/no-unnecessary-condition': 'warn',
        },
    },
    {
        // Audit runners keep Bun types even when another project includes them.
        files: ['audit-evidence/**/*.ts', 'audit-evidence/**/*.tsx'],
        languageOptions: {
            parserOptions: {
                project: [auditProject],
            },
        },
    },
    {
        ignores: [
            '.nuxt/**',
            '.output/**',
            '.or3-plugin-dev/**',
            '.nuxt-plugin-dev/**',
            '.nuxt-e2e*/**',
            '.claude/**',
            'output/**',
            'extensions/.store/**',
            'convex/**',
            'node_modules/**',
            'dist/**',
            'desktop/{dist,web,gen,target,icons}/**',
            'public/**',
            '**/*.test.ts',
            '**/*.test-d.ts',
            '**/*.vue',
            '**/*.d.ts',
            'tests/**',
            'types/**',
            'utils/**',
            'scripts/**',
            'app/plugins/**',
            'plugins/**',
            'convex/_generated/**',
            '*.config.ts',
            '*.config.mjs',
            'app.config.ts',
            'nuxt.config.ts',
            'vitest.config.ts',
            'playwright.config.ts',
            'convex/auth.config.ts',
        ],
    },
];
