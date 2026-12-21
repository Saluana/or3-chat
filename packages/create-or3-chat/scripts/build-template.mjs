import { spawn } from 'node:child_process';
import {
    cp,
    mkdir,
    readFile,
    readdir,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '../..');
const distRoot = join(packageRoot, 'dist');
const templateRoot = join(distRoot, 'template');
const generateLocks = process.argv.includes('--generate-locks');

export const FIRST_PARTY_VERSIONS = JSON.parse(
    await readFile(join(packageRoot, 'first-party-versions.json'), 'utf8')
);

const TOP_LEVEL_FILES = [
    '.node-version',
    '.dockerignore',
    '.gitignore',
    'Caddyfile',
    'Dockerfile',
    'LICENSE',
    'README.md',
    'app.config.ts',
    'compose.public.yaml',
    'compose.yaml',
    'config.or3.ts',
    'config.or3cloud.ts',
    'eslint.config.mjs',
    'nuxt.config.ts',
    'or3.config.json',
    'or3.config.schema.json',
    'or3.providers.generated.json',
    'raw-assets.d.ts',
    'tsconfig.eslint.extensions.json',
    'tsconfig.eslint.json',
    'tsconfig.json',
    'types.d.ts',
];

const RUNTIME_DIRECTORIES = [
    'app',
    'convex',
    'docs',
    'extensions',
    'modules',
    'plugins',
    'patches',
    'public',
    'server',
    'shared',
    'types',
    'utils',
    'packages/plugin-sdk',
    'scripts/cli',
    'scripts/plugin-runtime',
    'scripts/docker',
];

const SCRIPT_FILES = [
    'scripts/build-theme-css.ts',
    'scripts/compile-themes.ts',
    'scripts/theme-compiler.ts',
    'scripts/theme-discovery.ts',
];

// Removed from the generated project's dependencies.
const OPTIONAL_PROVIDERS = [
    'or3-provider-clerk',
    'or3-provider-convex',
    'or3-provider-s3',
];

function shouldCopy(source) {
    const path = relative(repoRoot, source).replaceAll('\\', '/');
    const parts = path.split('/');
    const fileName = parts.at(-1);
    // patch-package aborts the install when a patch's package is not installed.
    if (
        parts[0] === 'patches' &&
        OPTIONAL_PROVIDERS.some((name) => fileName?.startsWith(`${name}+`))
    ) {
        return false;
    }
    if (
        fileName === '.DS_Store' ||
        fileName === '.env' ||
        fileName?.startsWith('.env.') ||
        fileName?.endsWith('.log')
    ) {
        return false;
    }
    if (
        parts.some((part) =>
            [
                '.cache',
                '.data',
                '.git',
                '.nuxt',
                '.output',
                '__tests__',
                '__benchmarks__',
                'tests',
                'testing',
                'benchmarks',
                'coverage',
                'dist',
                'node_modules',
                'planning',
            ].includes(part)
        )
    ) {
        return false;
    }
    return !/\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
}

async function copyPath(path) {
    const source = join(repoRoot, path);
    const destination = join(templateRoot, path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination, {
        recursive: true,
        filter: shouldCopy,
    });
}

async function copyOptionalPath(path) {
    try {
        await stat(join(repoRoot, path));
    } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
    }
    await copyPath(path);
}

export function rewriteTemplateManifest(manifest) {
    const dependencies = { ...manifest.dependencies };
    for (const [name, version] of Object.entries(FIRST_PARTY_VERSIONS)) {
        if (name in dependencies) dependencies[name] = version;
    }
    for (const optionalProvider of OPTIONAL_PROVIDERS) {
        delete dependencies[optionalProvider];
    }

    const devDependencies = { ...manifest.devDependencies };
    for (const name of [
        '@playwright/test',
        '@vitest/coverage-v8',
        '@vue/test-utils',
        'fake-indexeddb',
        'jsdom',
        'vitest',
    ]) {
        delete devDependencies[name];
    }
    for (const [section, entries] of Object.entries({
        dependencies,
        devDependencies,
        optionalDependencies: manifest.optionalDependencies ?? {},
        peerDependencies: manifest.peerDependencies ?? {},
    })) {
        for (const [name, value] of Object.entries(entries)) {
            if (
                typeof value === 'string' &&
                value.startsWith('file:') &&
                !(
                    section === 'dependencies' &&
                    name === '@or3/plugin-sdk' &&
                    value === 'file:./packages/plugin-sdk'
                )
            ) {
                throw new Error(
                    `Template ${section} entry ${name} points outside the generated project: ${value}`
                );
            }
        }
    }

    return {
        name: 'or3-chat',
        version: manifest.version,
        private: true,
        type: 'module',
        license: manifest.license,
        engines: { ...manifest.engines },
        scripts: {
            build: 'nuxt build',
            start: 'node scripts/cli/start.mjs',
            dev: 'tsx scripts/cli/dev.ts',
            'dev:ssr':
                'tsx scripts/cli/dev.ts --or3-ssr --host 127.0.0.1 --port 3000',
            'dev:offline': 'tsx scripts/cli/dev.ts --or3-offline',
            generate: 'nuxt generate',
            'generate:static': 'tsx scripts/cli/nuxt-task.ts generate-static',
            preview: 'nuxt preview',
            'preview:static': 'npx --yes serve .output/public -l 4173',
            postinstall: manifest.scripts.postinstall,
            setup: 'tsx scripts/cli/or3-cloud.ts init',
            doctor: 'tsx scripts/cli/or3-cloud.ts doctor',
            'docker:up':
                'docker compose -f compose.yaml up --build -d --wait --wait-timeout 120',
            'docker:up:public':
                'docker compose -f compose.yaml -f compose.public.yaml up --build -d --wait --wait-timeout 120',
            'docker:logs': 'docker compose -f compose.yaml logs -f',
            'docker:down': 'docker compose -f compose.yaml down',
            'or3-cloud': 'tsx scripts/cli/or3-cloud.ts',
            'or3-cloud:init': 'tsx scripts/cli/or3-cloud.ts init',
            'or3-cloud:validate':
                'tsx scripts/cli/or3-cloud.ts validate',
            'or3-cloud:doctor': 'tsx scripts/cli/or3-cloud.ts doctor',
        },
        dependencies,
        devDependencies,
        optionalDependencies: manifest.optionalDependencies,
        overrides: manifest.overrides,
        trustedDependencies: manifest.trustedDependencies,
    };
}

function run(command, args, cwd) {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(command, args, { cwd, stdio: 'inherit' });
        child.once('error', rejectPromise);
        child.once('exit', (code) => {
            if (code === 0) resolvePromise();
            else {
                rejectPromise(
                    new Error(
                        `${command} ${args.join(' ')} failed with code ${code ?? 'unknown'}.`
                    )
                );
            }
        });
    });
}

function capture(command, args, cwd) {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
        let stdout = '';
        child.stdout.on('data', (chunk) => {
            stdout += String(chunk);
        });
        child.once('error', rejectPromise);
        child.once('exit', (code) => {
            if (code === 0) resolvePromise(stdout.trim());
            else rejectPromise(new Error(`${command} ${args.join(' ')} failed.`));
        });
    });
}

async function sourceRevision() {
    if (process.env.OR3_SOURCE_REVISION?.trim()) {
        return process.env.OR3_SOURCE_REVISION.trim();
    }
    if (process.env.GITHUB_SHA?.trim()) {
        return process.env.GITHUB_SHA.trim();
    }
    try {
        return await capture('git', ['rev-parse', 'HEAD'], repoRoot);
    } catch {
        return 'unknown';
    }
}

await rm(distRoot, { recursive: true, force: true });
await mkdir(templateRoot, { recursive: true });
await cp(join(packageRoot, 'src/index.mjs'), join(distRoot, 'index.mjs'));
for (const path of [...TOP_LEVEL_FILES, ...SCRIPT_FILES]) {
    await copyPath(path);
}
for (const path of RUNTIME_DIRECTORIES) {
    await copyOptionalPath(path);
}
// The generated source template still uses the repository Dockerfile. Keep
// the single provider-version contract available at the path that Docker's
// manifest preparation script resolves, without copying the creator itself.
await copyPath('packages/create-or3-chat/first-party-versions.json');

const rootManifest = JSON.parse(
    await readFile(join(repoRoot, 'package.json'), 'utf8')
);
const creatorManifest = JSON.parse(
    await readFile(join(packageRoot, 'package.json'), 'utf8')
);
const manifest = rewriteTemplateManifest(rootManifest);
await writeFile(
    join(templateRoot, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`
);
await writeFile(
    join(templateRoot, 'or3-release.json'),
    `${JSON.stringify(
        {
            or3Version: manifest.version,
            creatorVersion: creatorManifest.version,
            sourceRevision: await sourceRevision(),
        },
        null,
        2
    )}\n`
);

const gitignorePath = join(templateRoot, '.gitignore');
const gitignore = (await readFile(gitignorePath, 'utf8'))
    .split(/\r?\n/)
    .filter((line) => line.trim() !== 'package-lock.json')
    .join('\n');
await writeFile(join(templateRoot, '_gitignore'), gitignore);
await rm(gitignorePath);

if (generateLocks) {
    await run(
        'npm',
        ['install', '--package-lock-only', '--ignore-scripts'],
        templateRoot
    );
    await run('bun', ['install', '--lockfile-only', '--ignore-scripts'], templateRoot);
}

const files = await readdir(templateRoot);
console.log(
    `Built create-or3-chat template ${manifest.version} (${files.length} top-level entries${generateLocks ? ', npm and Bun locks included' : ''}).`
);
