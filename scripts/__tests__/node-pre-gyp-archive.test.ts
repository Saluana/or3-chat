import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('packages and restores a local binary with the tar security override', () => {
    const cli = createRequire(import.meta.url).resolve('@mapbox/node-pre-gyp/bin/node-pre-gyp');
    const cwd = mkdtempSync(join(tmpdir(), 'or3 archive '));
    try {
        const binary = join(cwd, 'lib', 'sample.node');
        mkdirSync(join(cwd, 'lib'));
        writeFileSync(binary, 'test payload');
        writeFileSync(join(cwd, 'package.json'), JSON.stringify({
            name: 'archive-check',
            version: '1.0.0',
            main: 'index.js',
            binary: {
                module_name: 'sample',
                module_path: 'lib',
                host: 'https://example.invalid/',
                package_name: 'sample.tar.gz',
            },
        }));
        const env = {
            ...process.env,
            npm_config_sample_binary_host_mirror: pathToFileURL(join(cwd, 'build/stage')).href + '/',
        };
        const run = (action: string) => execFileSync(process.execPath, [cli, action], {
            cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 5000,
        });
        run('package');
        unlinkSync(binary);
        run('install');
        expect(readFileSync(binary, 'utf8')).toBe('test payload');
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
});
