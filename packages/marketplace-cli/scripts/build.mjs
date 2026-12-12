import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { SUBPATH_ENTRIES } from '../../plugin-sdk/scripts/publish-entries.mjs';

const root = resolve(import.meta.dirname, '..');
const sdk = resolve(root, '../plugin-sdk');
const dist = join(root, 'dist');
const sdkBundle = join(dist, 'sdk');
const entry = join(root, 'src/index.mjs');

// Source commands retain their staging default. Installed distributions know
// their destination without consulting the project's environment or files.
export async function buildCli(target = 'production') {
    const origin = target === 'production' ? 'https://marketplace.or3.chat'
        : target === 'staging' ? 'https://staging.marketplace.or3.chat' : null;
    if (!origin) throw new Error('Choose either staging or production for the CLI download.');
    const output = await Bun.build({
        entrypoints: [entry], target: 'bun', format: 'esm', packages: 'bundle',
        define: { __OR3_DISTRIBUTION_ORIGIN__: JSON.stringify(origin) },
        naming: 'index.mjs', minify: false, external: ['vue/compiler-sfc'],
        plugins: [{
            name: 'installed-sdk-root',
            setup(build) {
                build.onLoad({ filter: /plugin-sdk[\\/]src[\\/]cli[\\/]shared\.ts$/ }, async ({ path }) => {
                    const source = await readFile(path, 'utf8');
                    const original = "return resolve(import.meta.dirname, '../..');";
                    if (!source.includes(original)) throw new Error('Check the SDK package layout before bundling.');
                    return { loader: 'ts', contents: source.replace(original, "return resolve(import.meta.dirname, 'sdk');") };
                });
            },
        }],
    });
    if (!output.success || output.outputs.length !== 1) throw new Error(output.logs.join('\n') || 'Expected one CLI bundle.');
    // Rebuild only this generated directory. Do not carry old SDK files or
    // unrelated local notes into the installable archive.
    await rm(dist, { recursive: true, force: true });
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, 'index.mjs'), await output.outputs[0].arrayBuffer());
    // Candidate identities hash the SDK source and the installed manifest. Copy
    // exactly that input, using the exports the SDK includes in a packed install.
    const manifest = JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8'));
    manifest.exports = Object.fromEntries(Object.entries(SUBPATH_ENTRIES).map(([key, path]) =>
        [key, { types: './dist/' + path + '.d.ts', import: './dist/' + path + '.js' }]));
    delete manifest.private;
    await mkdir(sdkBundle, { recursive: true });
    await writeFile(join(sdkBundle, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    const inputs = new Set(execFileSync('git', ['ls-files', '-z', '--', 'src'],
        { cwd: sdk, encoding: 'utf8' }).split('\0').filter(Boolean));
    // These new CLI entry points are also required when packing from the
    // development checkout before its changes have been staged.
    for (const file of ['cli/license.ts', 'cli/marketplace-check.ts', 'cli/source-inputs.ts', 'cli/vendor-sdk.ts',
        '__tests__/marketplace.test.ts']) inputs.add('src/' + file);
    for (const file of inputs) {
        if (!/^src\/.*\.(ts|mjs|json)$/.test(file)) continue;
        if (!(await lstat(join(sdk, file))).isFile()) throw new Error('Expected a regular SDK input.');
        const target = join(sdkBundle, file);
        await mkdir(dirname(target), { recursive: true });
        await cp(join(sdk, file), target);
    }
    for (const filename of ['LICENSE', 'THIRD_PARTY_NOTICES']) {
        await cp(join(sdk, filename), join(sdkBundle, filename));
    }
    console.error('Built or3-marketplace for ' + origin + ' with the SDK and Marketplace validators.');
}

if (import.meta.main) await buildCli();
