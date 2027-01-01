import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkV2PackageConformance } from '../plugin-runtime/check-v2-package-conformance';
import { checkV2PackageConformance as checkSdkConformance } from '../../packages/plugin-sdk/src/cli/conformance';
import { moduleSpecifiers } from '../../packages/plugin-sdk/src/conformance-engine';

const repoRoot = resolve(import.meta.dirname, '../..');
const fixtures = resolve(repoRoot, 'tests/plugin-runtime/v2-conformance');

function copyValidFixture(): string {
    const target = mkdtempSync(resolve(tmpdir(), 'or3-v2-conformance-'));
    cpSync(resolve(fixtures, 'valid'), target, { recursive: true });
    return target;
}

function issueCodes(root: string): Promise<string[]> {
    return checkV2PackageConformance(root, { repoRoot }).then((result) =>
        result.issues.map((issue) => issue.code)
    );
}

describe('Plugin V2 package conformance', () => {
    it('accepts a package that imports only declared host externals', async () => {
        const result = await checkV2PackageConformance(resolve(fixtures, 'valid'), {
            repoRoot,
        });
        expect(result.status).toBe('conformant');
        expect(result.issues).toEqual([]);
    });

    it('keeps private-import V1 packages on the legacy path', async () => {
        const result = await checkV2PackageConformance(resolve(fixtures, 'legacy-v1'), {
            repoRoot,
        });
        expect(result.status).toBe('legacy-v1');
        expect(result.issues).toEqual([]);
    });

    it('rejects OR3 private aliases', async () => {
        const root = copyValidFixture();
        writeFileSync(
            resolve(root, 'client.mjs'),
            "import value from '~/app/private'; export default value;\n"
        );
        expect(await issueCodes(root)).toContain('private-host-import');
    });

    it('rejects a multiline named private import', async () => {
        const root = copyValidFixture();
        writeFileSync(
            resolve(root, 'client.mjs'),
            "import {\n  value\n} from '~/app/private';\nexport default value;\n"
        );
        expect(await issueCodes(root)).toContain('private-host-import');
    });

    it('rejects Nuxt auto-import usage even without an import declaration', async () => {
        const root = copyValidFixture();
        writeFileSync(
            resolve(root, 'client.mjs'),
            "export default { setup() { const state = ref('unsafe'); return state; } };\n"
        );
        expect(await issueCodes(root)).toContain('nuxt-auto-import');
    });

    it.each([
        "const ref = (value) => ({ value }); export default ref('local');",
        'export default links => links.map((ref, index) => [index, ref]);',
        'export default (ref) => { return ref.items.map(item => ref.id + item); };',
        'export default ref => ref.ok ? ref.id : ref.fallback;',
        'export default ref =>\n    ref.id +\n    ref.value;',
        'export default ref => ref.ok ?\n    ref.id :\n    ref.fallback;',
        'export default ref => ref.items\n    .map(item => ref.id + item);',
        'export default ($fetch) => $fetch("/data");',
    ])('allows local bindings that share auto-import names in %s', async (source) => {
        const root = copyValidFixture();
        writeFileSync(resolve(root, 'client.mjs'), source);
        expect(await issueCodes(root)).not.toContain('nuxt-auto-import');
        const sdk = await checkSdkConformance(root);
        expect(sdk.issues.map((item) => item.code)).not.toContain('nuxt-auto-import');
    });

    it.each([
        'const label = (ref) => ref.id; export const count = ref(0);',
        'const label = ref => { return ref.id }; export const count = ref(0);',
        'export const count = ref(0); const label = ref => ref.id;',
        'export default [items.map((ref, index) => [index, ref]), ref(0)];',
        'export default items.map(ref => ref.id).map(item => ref(item));',
        'const label = ref => ref.id\nexport const count = ref(0);',
        'const label = ref => ref.id\nref(0);',
        'const label = ref => ref.id\nconst next = ref(0);',
        'export default [($fetch) => $fetch("/local"), $fetch("/outside")];',
    ])('does not extend arrow parameter scope to unrelated uses in %s', async (source) => {
        const root = copyValidFixture();
        writeFileSync(resolve(root, 'client.mjs'), source);
        const sdk = await checkSdkConformance(root);
        expect(sdk.issues.map(item => item.code)).toContain('nuxt-auto-import');
        expect(await issueCodes(root)).toContain('nuxt-auto-import');
    });

    it('accepts minified host imports in the packed artifact without hiding real bare imports', async () => {
        const root = copyValidFixture();
        writeFileSync(resolve(root, 'client.mjs'),
            'import{computed as c,onMounted as m,ref as r}from"vue";const value=c(()=>r(1));export default {value,m};\n');
        const valid = await checkSdkConformance(root, { mode: 'artifact' });
        expect(valid.status).toBe('conformant');

        writeFileSync(resolve(root, 'client.mjs'),
            'import{computed as c}from"vue";import missing from"undeclared-package";export default c(missing);\n');
        const invalid = await checkSdkConformance(root, { mode: 'artifact' });
        expect(invalid.issues.map((entry) => entry.code)).toContain('unresolved-bare-import');
    });

    it('only treats from as a module specifier when it belongs to an import or export', () => {
        expect(moduleSpecifiers('Review the output from "${G}" before continuing.')).toEqual([]);
        expect(moduleSpecifiers('import{value}from"vue";export{value}from"module";')).toEqual([
            'vue',
            'module',
        ]);
    });

    it('rejects unresolved bare imports outside the host external allowlist', async () => {
        const root = copyValidFixture();
        writeFileSync(
            resolve(root, 'client.mjs'),
            "import leftPad from 'left-pad'; export default leftPad;\n"
        );
        expect(await issueCodes(root)).toContain('unresolved-bare-import');
    });

    it('accepts declared build dependencies for a trusted host source package', async () => {
        const root = copyValidFixture();
        const manifestPath = resolve(root, 'or3.manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        manifest.trust = 'trusted-host';
        manifest.runtime.client.isolation = 'host';
        writeFileSync(manifestPath, JSON.stringify(manifest));
        const packagePath = resolve(root, 'package.json');
        const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
        packageJson.dependencies['or3-workflow-core'] = '0.1.4';
        writeFileSync(packagePath, JSON.stringify(packageJson));
        writeFileSync(resolve(root, 'client.mjs'),
            "import { compile } from 'or3-workflow-core'; export default compile;\n");

        expect(await issueCodes(root)).not.toContain('unresolved-bare-import');
        writeFileSync(resolve(root, 'client.mjs'),
            "import missing from 'undeclared-package'; export default missing;\n");
        expect(await issueCodes(root)).toContain('unresolved-bare-import');
    });

    it('scans export-from, dynamic import, require and import type', async () => {
        const root = copyValidFixture();
        writeFileSync(
            resolve(root, 'client.mjs'),
            [
                "import type { A } from 'type-pad';",
                "const b = require('require-pad');",
                "const c = await import('dynamic-pad');",
                "export { d } from 'export-pad';",
                "export type { E } from 'export-type-pad';",
                'export default { b, c };',
                '',
            ].join('\n')
        );
        const codes = await issueCodes(root);
        expect(codes.filter((code) => code === 'unresolved-bare-import').length).toBe(5);
    });

    it('does not treat a member call named require as a module require', async () => {
        const root = copyValidFixture();
        writeFileSync(
            resolve(root, 'client.mjs'),
            "export default { run(context) { context.features.require('host.contributions'); } };\n"
        );
        expect(await issueCodes(root)).not.toContain('unresolved-bare-import');
    });

    it('rejects malformed or blank manifest engine ranges before installation', async () => {
        const root = copyValidFixture();
        const path = resolve(root, 'or3.manifest.json');
        const manifest = JSON.parse(readFileSync(path, 'utf8'));
        manifest.engines = { or3: 'latest', pluginApi: '  ' };
        writeFileSync(path, JSON.stringify(manifest));

        const result = await checkSdkConformance(root);
        expect(result.issues).toEqual(expect.arrayContaining([
            expect.objectContaining({ code: 'manifest-invalid', subject: 'engines.or3' }),
            expect.objectContaining({ code: 'plugin-api-range-invalid' }),
        ]));
    });

    it('rejects incompatible SDK dependency and manifest API ranges', async () => {
        const root = copyValidFixture();
        const packageJsonPath = resolve(root, 'package.json');
        const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
        packageJson.dependencies['@or3/plugin-sdk'] = '^3.0.0';
        writeFileSync(packageJsonPath, JSON.stringify(packageJson));
        const manifestPath = resolve(root, 'or3.manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        manifest.engines.pluginApi = '^3.0.0';
        writeFileSync(manifestPath, JSON.stringify(manifest));

        expect(await issueCodes(root)).toEqual(
            expect.arrayContaining(['sdk-range-mismatch', 'plugin-api-range-mismatch'])
        );
    });

    it('rejects a server route path the host installer cannot accept', async () => {
        const root = copyValidFixture();
        const manifestPath = resolve(root, 'or3.manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        manifest.runtime.server = {
            routes: [{ method: 'POST', path: '/workflows/background', handler: 'server/background.mjs' }],
        };
        writeFileSync(manifestPath, JSON.stringify(manifest));

        expect(await issueCodes(root)).toContain('server-route-path-invalid');
    });
});
