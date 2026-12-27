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
const hostedBillingProject = './tsconfig.eslint.hosted-billing.json';

// typescript-eslint builds the listed programs in order until one contains the
// file, and keeps each for the life of the process. Give each folder only the
// programs that can own its files. The first match wins, so the order matters.
const appProject = './tsconfig.eslint.app.json';
const serverProject = './tsconfig.eslint.server.json';
const sharedProject = './tsconfig.eslint.shared.json';
const nodeProject = './tsconfig.eslint.node.json';
const folderProjects = [
    { files: ['app/**/*.{ts,tsx}'], project: [appProject] },
    // The app program reaches server and shared files through Nitro route types,
    // so it stays first to keep resolving them the same way.
    { files: ['server/**/*.{ts,tsx}'], project: [appProject, serverProject] },
    { files: ['shared/**/*.{ts,tsx}'], project: [appProject, serverProject, sharedProject] },
    { files: ['modules/*.ts', 'config.or3.ts', 'config.or3cloud.ts'], project: [nodeProject] },
    { files: ['packages/plugin-sdk/**/*.{ts,tsx}'], project: [appProject, lintProject] },
    { files: ['packages/hosted-billing/**/*.{ts,tsx}'], project: [hostedBillingProject, lintProject] },
    { files: ['packages/{or3-cloud,cloud-waitlist}/**/*.{ts,tsx}'], project: [lintProject] },
];
// These need every generated Nuxt config; without them the base list applies.
const folderConfigs = existingProjects.length === nuxtProjects.length
    ? folderProjects.map(({ files, project }) => ({ files, languageOptions: { parserOptions: { project } } }))
    : [];

export default [
    {
        // Only lint TypeScript files (not Vue - Vue files need vue-eslint-parser)
        files: ['**/*.ts', '**/*.tsx'],
        languageOptions: {
            parser: tsParser,
            parserOptions: {
                project: existingProjects.length
                    ? [...existingProjects, hostedBillingProject, lintProject, auditProject]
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
    ...folderConfigs,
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
            '**/dist/**',
            'test-results/**',
            'playwright-report/**',
            'coverage/**',
            '.data/**',
            '.or3/**',
            '.artifacts/**',
            '.or3-pack/**',
            'desktop/{web,gen,target,icons}/**',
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
