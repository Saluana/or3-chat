// Create a local static asset for a subsequent Marketplace build. This script
// never publishes a registry package or contacts a deployed Marketplace.
import { buildCli } from './build.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--target')) {
    throw new Error('Use marketplace:submit:stage [--target staging|production].');
}
await buildCli(args[1] ?? 'staging');
const cwd = resolve(import.meta.dirname, '..');
const output = resolve(cwd, '../../../or3-marketplace/public/downloads');
await mkdir(output, { recursive: true });
const temp = await mkdtemp(join(output, '.cli-build-'));
try {
    const [info] = JSON.parse(execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--json',
        '--pack-destination', temp], { cwd, encoding: 'utf8' }));
    for (const { path } of info.files) {
        if (!/^(?:bin\/or3-marketplace\.cjs|dist\/index\.mjs|dist\/sdk\/(?:LICENSE|THIRD_PARTY_NOTICES|package\.json|src\/.*\.(?:ts|mjs|json))|skills\/or3-marketplace-submit\/(?:SKILL\.md|agents\/openai\.yaml)|README\.md|LICENSE|package\.json)$/.test(path)) {
            throw new Error('Unexpected file in CLI archive: ' + path);
        }
    }
    const path = join(temp, info.filename);
    const sha = createHash('sha256').update(await readFile(path)).digest('hex');
    // A project can keep using the exact reviewed CLI after a newer one ships.
    await copyFile(path, join(output, 'or3-marketplace-' + sha + '.tgz'));
    await rename(path, join(output, 'or3-marketplace.tgz'));
    console.error('Staged /downloads/or3-marketplace.tgz locally, SHA-256 ' + sha);
} finally { await rm(temp, { recursive: true, force: true }); }
