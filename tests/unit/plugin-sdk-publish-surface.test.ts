import { statSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    SUBPATH_ENTRIES,
} from '../../packages/plugin-sdk/scripts/publish-entries.mjs';
import { readPackageZip } from '../../packages/plugin-sdk/src/cli/archive';

/**
 * The published package rewrites `exports` to `./dist/<entry>.js` and `files`
 * ships `dist`, so a subpath whose module is not in the JavaScript build would
 * resolve to a file that does not exist. (The declarations are emitted for every
 * source file, which is what made this easy to miss.)
 */
const packageRoot = resolve(import.meta.dirname, '../../packages/plugin-sdk');

describe('plugin SDK published surface', () => {
    it('runs the documented workflow from a packed SDK in an external directory', async () => {
        const external = mkdtempSync(resolve(tmpdir(), 'or3-sdk-external-'));
        const buildSource = resolve(external, 'sdk-source');
        const originalManifest = readFileSync(resolve(packageRoot, 'package.json'), 'utf8');
        function run(command: string, args: string[], cwd = external): string {
            const result = spawnSync(command, args, {
                cwd, encoding: 'utf8', timeout: 60_000,
                env: { ...process.env, NODE_PATH: '', BUN_INSTALL_CACHE_DIR: resolve(external, '.bun-cache') },
            });
            if (result.error || result.status !== 0) {
                throw new Error(`${command} ${args.join(' ')}: ${result.error ?? result.stderr}\n${result.stdout}`);
            }
            return result.stdout;
        }
        try {
            // The build deletes dist: build a copy so
            // concurrent tests and developer builds keep their own SDK intact.
            cpSync(packageRoot, buildSource, {
                recursive: true,
                filter: (path) => !['node_modules', 'dist', '.publish-backup.json'].some(
                    (name) => path === resolve(packageRoot, name)
                ),
            });
            symlinkSync(resolve(packageRoot, '../../node_modules'), resolve(buildSource, 'node_modules'), 'dir');
            const source = resolve(buildSource, 'package.json');
            const modified = statSync(source).mtimeMs;
            run('bun', ['run', 'pack:local', '--destination', external], buildSource);
            expect(statSync(source).mtimeMs).toBe(modified);
            expect(readFileSync(resolve(packageRoot, 'LICENSE'), 'utf8')).toMatch(/^MIT License\n/);
            expect(JSON.parse(originalManifest)).toMatchObject({
                license: 'MIT',
                peerDependenciesMeta: { vue: { optional: true } }, engines: { bun: expect.any(String) },
            });
            expect(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')).toBe(originalManifest);
            writeFileSync(resolve(external, 'package.json'), '{"private":true,"type":"module"}\n');
            const version = JSON.parse(originalManifest).version;
            const tarball = `./or3-plugin-sdk-${version}.tgz`;
            run('bun', ['add', tarball]);
            const cli = resolve(external, 'node_modules/.bin/or3-plugin');
            run(cli, ['create', '--id', 'or3.example', '--dir', './example', '--sdk-source', tarball]);
            const example = resolve(external, 'example');
            run('bun', ['install'], example);
            expect(realpathSync(resolve(example, 'node_modules/@or3/plugin-sdk'))).toContain(realpathSync(external));
            run(cli, ['validate', './example']);
            const pkg = JSON.parse(readFileSync(resolve(example, 'package.json'), 'utf8'));
            expect(pkg.devDependencies['@or3/plugin-sdk']).toBe('file:.vendor/or3-plugin-sdk.tgz');
            const config = resolve(example, '.authoring/profile.config.mjs');
            writeFileSync(config, readFileSync(config, 'utf8').replace(
                'manifestVersion: 2,', 'manifestVersion: 2, license: "LicenseRef-Fixture OR MIT",'
            ));
            run('bun', ['run', 'profile:generate'], example);
            writeFileSync(resolve(example, 'LICENSE'), 'Fixture license');
            writeFileSync(resolve(example, 'THIRD_PARTY_NOTICES'), 'Fixture notices');
            run('git', ['init', '-q'], example);
            run('git', ['add', '.'], example);
            run('git', ['-c', 'user.name=SDK Test', '-c', 'user.email=sdk@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'], example);
            const clone = resolve(external, 'clean-clone');
            run('git', ['clone', '-q', example, clone]);
            rmSync(resolve(external, tarball));
            run('bun', ['install', '--frozen-lockfile'], clone);
            const clonedCli = resolve(clone, 'node_modules/.bin/or3-plugin');
            const report = JSON.parse(run(clonedCli, ['marketplace-check', '.'], clone));
            expect(report).toMatchObject({ status: 'ready', issues: [], source: { dirty: false } });
            run(clonedCli, ['candidate', '.', '--out', '../candidate'], clone);
            const verified = JSON.parse(run(clonedCli, ['candidate', '--verify', '../candidate'], clone));
            expect(verified).not.toHaveProperty('packageFiles');
            const inventory = JSON.parse(run(clonedCli, ['candidate', '--verify', '../candidate', '--inventory'], clone));
            expect(inventory.sourceFiles).toContainEqual({ path: '.vendor/or3-plugin-sdk.tgz', bytes: expect.any(Number) });
            expect(inventory.packageFiles).not.toContainEqual(expect.objectContaining({ path: '.vendor/or3-plugin-sdk.tgz' }));
            run(clonedCli, ['candidate', '--qualify', '.', '--candidate', '../candidate'], clone);
            // Copy filtering alone cannot prevent a local module from being inlined.
            writeFileSync(resolve(clone, '.git/info/exclude'), 'ignored.js\n');
            writeFileSync(resolve(clone, 'ignored.js'), 'console.log("local only")');
            const client = resolve(clone, 'client.mjs');
            const originalClient = readFileSync(client, 'utf8');
            writeFileSync(client, 'import "./ignored.js";\n' + originalClient);
            expect(() => run(clonedCli, ['build', '.'], clone)).toThrow(/ignored.js.*excluded/);
            writeFileSync(resolve(external, 'outside.js'), 'console.log("private")');
            symlinkSync(resolve(external, 'outside.js'), resolve(clone, 'link.js'));
            for (const path of ['../outside.js', './link.js']) {
                writeFileSync(client, `import "${path}";\n` + originalClient);
                expect(() => run(clonedCli, ['build', '.'], clone)).toThrow(/outside.js.*excluded/);
            }
            run(cli, ['test', './example']);
            const built = JSON.parse(run(cli, ['build', './example']));
            const builtEntry = readFileSync(resolve(example, 'dist/client.mjs'), 'utf8');
            expect(builtEntry).not.toContain('@or3/plugin-sdk');
            // Packing must preserve the built bytes even if source changed.
            writeFileSync(resolve(example, 'client.mjs'), "import 'must-not-ship';\n");
            const packed = JSON.parse(run(cli, ['pack', './example', '--archive', './example.or3pkg']));
            expect(packed.digest).toBe(built.digest);
            const extracted = resolve(external, 'extracted');
            await readPackageZip(readFileSync(resolve(external, 'example.or3pkg')), { extractDirectory: extracted });
            expect(readFileSync(resolve(extracted, 'client.mjs'), 'utf8')).toBe(builtEntry);
            run(cli, ['inspect', './example.or3pkg']);
        } finally {
            rmSync(external, { recursive: true, force: true });
        }
    }, 120_000);

    it('exports the subpaths the repository package declares', () => {
        const manifest = JSON.parse(
            readFileSync(resolve(packageRoot, 'package.json'), 'utf8')
        ) as { exports: Record<string, { import: string }> };
        // The repository manifest points at source; the staging script rewrites it for the
        // published tarball. Both must cover the same subpaths.
        expect(Object.keys(manifest.exports).sort()).toEqual(
            Object.keys(SUBPATH_ENTRIES).sort()
        );
        for (const entry of Object.values(manifest.exports)) {
            expect(entry.import.startsWith('./src/')).toBe(true);
        }
    });
});
