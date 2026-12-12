// Only this maintenance command needs both repositories. Developers and CI
// use the checked-in snapshot, including when running directly from source.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--check')) {
    throw new Error('Usage: bun packages/marketplace-cli/scripts/sync-contracts.mjs [--check]');
}
if (Bun.version !== '1.3.14') throw new Error('Use Bun 1.3.14 for deterministic Marketplace validator generation.');
const marketplace = resolve(import.meta.dirname, '../../../../or3-marketplace');
const output = resolve(import.meta.dirname, '../src/contracts.mjs');
if (!existsSync(resolve(marketplace, 'shared/validation/submission-files.ts'))) {
    throw new Error('Place or3-marketplace next to or3-chat to regenerate or check the validator snapshot.');
}

// Load only the exports below in place of this script. Run from the
// Marketplace tree so source labels are relative to that repository.
process.chdir(marketplace);
const contents = `
export { selectFiles, selectionProblems } from '../../../../or3-marketplace/shared/validation/submission-files.ts';
export { scanCredentialText } from '../../../../or3-marketplace/shared/validation/archive-safety.ts';
export { checkGitHubPackage, safeGitHubPath, githubMetadataBytes } from '../../../../or3-marketplace/shared/validation/github-package.ts';
export { parseManifestV2 } from '../../../../or3-marketplace/shared/validation/manifest.ts';
export { CATALOG_CATEGORIES, CATALOG_TAGS, CATALOG_LIMITS } from '../../../../or3-marketplace/shared/contracts/catalog.ts';
export { parseDraftListingMetadata, parseListingMetadata, isSemverVersion, isPluginId } from '../../../../or3-marketplace/shared/validation/catalog.ts';
`;
const result = await Bun.build({
    entrypoints: [import.meta.path], target: 'browser', format: 'esm',
    packages: 'external', minify: false, sourcemap: 'none',
    plugins: [{
        name: 'marketplace-cli-contracts',
        setup(build) {
            build.onLoad({ filter: /sync-contracts\.mjs$/ }, () => ({ contents, loader: 'js' }));
        },
    }],
});
if (!result.success || result.outputs.length !== 1) throw new Error('Expected one Marketplace validator bundle.');
const code = await result.outputs[0].text();
if (new Bun.Transpiler({ loader: 'js' }).scanImports(code).length ||
    code.includes(marketplace) || code.includes('node_modules/')) {
    throw new Error('Marketplace validators must be self-contained, portable first-party code.');
}
const snapshot = '// Generated from or3-marketplace with Bun 1.3.14. Do not edit.\n' +
    '// Regenerate with bun packages/marketplace-cli/scripts/sync-contracts.mjs in or3-chat.\n' +
    code;
if (args.includes('--check')) {
    if (await readFile(output, 'utf8') !== snapshot) {
        throw new Error('Marketplace validators changed. Run bun packages/marketplace-cli/scripts/sync-contracts.mjs and review the diff.');
    }
    console.log('Marketplace validator snapshot matches the source.');
} else {
    await writeFile(output, snapshot);
    console.log('Updated the Marketplace validator snapshot.');
}
