import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    PROVIDER_PACKAGE_CONTRACTS,
    SUPPORTED_PROVIDER_STACKS,
    providerIdToModuleId,
    requiredProviderModules,
    SUPABASE_PACKAGE,
    SUPABASE_VERSION,
} from '~~/shared/cloud/provider-compatibility';
import {
    AUTH_PROVIDER_ID_LIST,
    STORAGE_PROVIDER_ID_LIST,
    SYNC_PROVIDER_ID_LIST,
} from '~~/shared/cloud/provider-ids';

import { buildOr3CloudConfigFromEnv } from '../../server/admin/config/resolve-config';

const root = resolve(import.meta.dirname, '../..');
const rootManifest = JSON.parse(
    readFileSync(resolve(root, 'package.json'), 'utf8'),
) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
};
const dependencySpecs = {
    ...rootManifest.dependencies,
    ...rootManifest.devDependencies,
};

function readProviderManifest(packageName: string) {
    const path = resolve(root, 'node_modules', packageName, 'package.json');
    expect(existsSync(path), `${packageName} must be installed`).toBe(true);
    return {
        path,
        manifest: JSON.parse(readFileSync(path, 'utf8')) as {
            name?: string;
            exports?: Record<string, string | { import?: string }>;
        },
    };
}

describe('installed provider package contract', () => {
    it('keeps all six standard packages mandatory and the local stack opt-in', () => {
        const mandatory = Object.entries(PROVIDER_PACKAGE_CONTRACTS)
            .filter(([, contract]) => !contract.optional)
            .map(([id]) => id);
        expect(mandatory.sort()).toEqual(['basic-auth', 'clerk', 'convex', 'fs', 's3', 'sqlite']);
        // Source wizard users can have an explicit local dependency.
        const local = dependencySpecs[SUPABASE_PACKAGE];
        if (local && local !== SUPABASE_VERSION && local !== '^' + SUPABASE_VERSION) expect(local).toMatch(/^(file:|\.\.?\/|\/)/);
        if (existsSync(resolve(root, 'node_modules', SUPABASE_PACKAGE, 'package.json'))) {
            const { path, manifest } = readProviderManifest(SUPABASE_PACKAGE);
            expect(manifest.name).toBe(SUPABASE_PACKAGE);
            expect(manifest.exports?.['./nuxt']).toEqual({ import: './dist/module.mjs' });
            expect(existsSync(resolve(path, '../dist/module.mjs'))).toBe(true);
        }
        expect(providerIdToModuleId('postgres')).toBeNull();
        expect(providerIdToModuleId('custom')).toBeNull();
        expect(providerIdToModuleId('third-party')).toBe('or3-provider-third-party/nuxt');
    });

    it('limits SSR credential forwarding to the selected session namespace', () => {
        const pattern = PROVIDER_PACKAGE_CONTRACTS.supabase?.ssrSessionCookie;
        const prefix = 'or3_sb_' + 'a'.repeat(16);
        const session = prefix + '_11111111-1111-1111-1111-111111111111_';
        expect(pattern?.test(session + 'refresh=value; HttpOnly')).toBe(true);
        expect(pattern?.test('__Host-' + session + 'access=value; Secure')).toBe(true);
        for (const value of [prefix + '=pointer', 'other=' + session + 'refresh=value', session + 'other=']) {
            expect(pattern?.test(value)).toBe(false);
        }
        for (const contract of Object.values(PROVIDER_PACKAGE_CONTRACTS).filter(c => !c.optional)) {
            expect(contract.ssrSessionCookie).toBeUndefined();
        }
    });

    it.each(Array.from({ length: 8 }, (_, mask) => mask))(
        'resolves each package once for role mask %i, including transfer-disabled workspace provisioning',
        mask => {
            const env = {
                SSR_AUTH_ENABLED: 'true',
                OR3_AUTH_PROVIDER: mask & 1 ? 'supabase' : 'basic-auth',
                AUTH_PROVIDER: 'clerk',
                OR3_SYNC_PROVIDER: mask & 2 ? 'postgresql' : 'sqlite',
                OR3_CLOUD_SYNC_ENABLED: 'false',
                OR3_SYNC_ENABLED: 'true',
                NUXT_PUBLIC_STORAGE_PROVIDER: mask & 4 ? 'supabase' : 'fs',
            };
            const config = buildOr3CloudConfigFromEnv(env, { strict: false });
            expect(config.sync.enabled).toBe(false);
            const modules = requiredProviderModules(config, env).map(item => item.moduleId);
            const expected = [
                ...(mask & 1 ? [] : ['or3-provider-basic-auth/nuxt']),
                ...(mask & 2 ? [] : ['or3-provider-sqlite/nuxt']),
                ...(mask & 4 ? [] : ['or3-provider-fs/nuxt']),
                ...(mask ? ['or3-provider-supabase/nuxt'] : []),
            ];
            expect(modules.sort()).toEqual(expected.sort());
        },
    );

    it.each(Object.values(PROVIDER_PACKAGE_CONTRACTS).filter(contract => !contract.optional))(
        '$packageName loads its exported Nuxt module implementation',
        async ({ packageName }) => {
            const spec = dependencySpecs[packageName];
            expect(spec).toBeTruthy();
            const { path, manifest } = readProviderManifest(packageName);
            expect(manifest.name).toBe(packageName);
            const nuxtExport = manifest.exports?.['./nuxt'];
            const target =
                typeof nuxtExport === 'string'
                    ? nuxtExport
                    : nuxtExport?.import;
            expect(target).toBeTruthy();
            expect(existsSync(resolve(path, '..', target!))).toBe(true);

            const moduleId = `${packageName}/nuxt`;
            const implementation = await import(/* @vite-ignore */ moduleId);
            expect(implementation.default).toBeTypeOf('function');
        },
    );
});

describe('provider stack contract parity', () => {
    it('keeps canonical provider ID lists aligned with shipped contracts', () => {
        for (const [id, contract] of Object.entries(
            PROVIDER_PACKAGE_CONTRACTS,
        )) {
            if (contract.roles.includes('auth')) {
                expect(AUTH_PROVIDER_ID_LIST).toContain(id);
            }
            if (contract.roles.includes('sync')) {
                expect(SYNC_PROVIDER_ID_LIST).toContain(id);
            }
            if (contract.roles.includes('storage')) {
                expect(STORAGE_PROVIDER_ID_LIST).toContain(id);
            }
        }
    });

    it.each(SUPPORTED_PROVIDER_STACKS)(
        '$id resolves exactly the modules selected by its runtime configuration',
        (stack) => {
            const env = {
                SSR_AUTH_ENABLED: String(Boolean(stack.auth)),
                OR3_AUTH_PROVIDER: stack.auth ?? 'supabase',
                OR3_SYNC_PROVIDER: stack.sync ?? 'postgresql',
                NUXT_PUBLIC_STORAGE_PROVIDER: stack.storage ?? 'supabase',
            };
            const config = buildOr3CloudConfigFromEnv(env, { strict: false });
            const expected = new Set<string>();
            const selections = [
                ['auth', stack.auth],
                ['sync', stack.sync],
                ['storage', stack.storage],
            ] as const;
            for (const [role, id] of selections) {
                if (!id) continue;
                const contract = PROVIDER_PACKAGE_CONTRACTS[id];
                expect(
                    contract,
                    `${stack.id} has unknown ${role} provider ${id}`,
                ).toBeDefined();
                expect(contract!.roles).toContain(role);
                expected.add(`${contract!.packageName}/nuxt`);
            }
            const actual = requiredProviderModules(config, env).map(item => item.moduleId);
            expect(actual.sort()).toEqual([...expected].sort());
        },
    );
});

// Real package layouts protect resolution semantics, not a mock implementation.
describe('configured module entry resolution', () => {
    it('resolves import exports, linked packages and local entries without evaluating them', async () => {
        const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } =
            await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { resolveModuleEntry } =
            await import('../../shared/config/module-resolution');
        const fixture = mkdtempSync(resolve(tmpdir(), 'or3-modules-'));
        try {
            const source = resolve(fixture, 'source');
            mkdirSync(source);
            writeFileSync(
                resolve(source, 'module.mjs'),
                'throw new Error("must not execute during resolution");',
            );
            writeFileSync(
                resolve(source, 'package.json'),
                JSON.stringify({
                    name: '@vendor/provider',
                    type: 'module',
                    exports: {
                        '.': { import: './module.mjs' },
                        './nuxt': { import: './module.mjs' },
                        './missing': './absent.mjs',
                    },
                }),
            );
            mkdirSync(resolve(fixture, 'node_modules/@vendor'), {
                recursive: true,
            });
            symlinkSync(
                source,
                resolve(fixture, 'node_modules/@vendor/provider'),
            );
            symlinkSync(source, resolve(fixture, 'node_modules/provider'));
            for (const id of [
                '@vendor/provider',
                '@vendor/provider/nuxt',
                'provider',
                'provider/nuxt',
                './source/module.mjs',
                resolve(source, 'module.mjs'),
            ]) {
                const result = resolveModuleEntry(id, fixture);
                expect(result.ok, id).toBe(true);
                if (result.ok)
                    expect(readFileSync(result.entry, 'utf8')).toContain(
                        'must not execute',
                    );
            }
            for (const id of [
                '@vendor/absent/nuxt',
                '@vendor/provider/private',
                '@vendor/provider/missing',
                '@vendor',
                'node:fs',
                '../absent.ts',
            ]) {
                expect(resolveModuleEntry(id, fixture).ok, id).toBe(false);
            }
        } finally {
            rmSync(fixture, { recursive: true, force: true });
        }
    });
});
