// @vitest-environment node
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build, transform } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { generateAdminPassword } from '../../shared/cloud/wizard/admin-dashboard';
import { createDefaultAnswers } from '../../shared/cloud/wizard/catalog';
import { applyAnswers } from '../../shared/cloud/wizard/apply';
import { buildDeployPlan } from '../../shared/cloud/wizard/deploy';
import {
    buildApplyOnlySuccessBody,
    buildCheatSheetLines,
    formatStartCommand,
} from '../../shared/cloud/wizard/next-steps';
import {
    deriveEnvFromAnswers,
    deriveWizardOwnedEnvUpdates,
} from '../../shared/cloud/wizard/derive';
import { getWizardSteps } from '../../shared/cloud/wizard/steps';
import {
    createDependencyInstallPlan,
    executeDependencyInstallPlan,
    parseInstallPackageManager,
} from '../../shared/cloud/wizard/install-plan';
import {
    captureWizardRollbackSnapshots,
    restoreWizardRollbackSnapshots,
} from '../../shared/cloud/wizard/deploy-rollback';
import { createCleanWizardDeployEnv } from '../../shared/cloud/wizard/runtime-env';
import { buildRedactedSummary, sanitizeAnswersForSession, validateAnswers } from '../../shared/cloud/wizard/validation';
import { ENV_KEY_CONTRACT } from '../../shared/cloud/env-contract';
import { QUALIFIED_PROVIDER_VERSIONS } from '../../shared/cloud/wizard/provider-versions';
import type { WizardAnswers, WizardStep } from '../../shared/cloud/wizard/types';
import { writeEnvFileDetailed } from '../../server/admin/config/env-file';

function validRecommendedAnswers() {
    const answers = createDefaultAnswers({
        instanceDir: '/tmp/or3-chat',
    });
    return {
        ...answers,
        basicAuthJwtSecret: 'jwt-secret-jwt-secret-jwt-secret-1234',
        basicAuthBootstrapEmail: 'admin@example.com',
        basicAuthBootstrapPassword: 'SuperSecurePassword123',
        fsTokenSecret: 'fs-token-secret-fs-token-secret-fs-token',
        fsRoot: '/tmp/or3-storage',
        adminUsername: 'admin',
        adminPassword: 'AdminPassword123',
    };
}

function getStepById(steps: WizardStep[], id: string): WizardStep {
    const step = steps.find((candidate) => candidate.id === id);
    expect(step).toBeDefined();
    return step as WizardStep;
}

function visibleFieldKeys(step: WizardStep, answers: WizardAnswers): string[] {
    return step.fields
        .filter((field) =>
            typeof field.visibleWhen === 'function'
                ? field.visibleWhen(answers)
                : true
        )
        .map((field) => String(field.key));
}

describe('or3 cloud wizard validation', () => {
    it('loads default wizard answers in a browser without Node globals', async () => {
        const bundle = await build({
            stdin: {
                contents: `import { createDefaultAnswers } from './shared/cloud/wizard/catalog';
                    globalThis.answers = createDefaultAnswers({ instanceDir: '/opt/or3' });`,
                resolveDir: process.cwd(),
                loader: 'ts',
            },
            bundle: true,
            platform: 'browser',
            format: 'iife',
            write: false,
            logLevel: 'silent',
        });
        const browser: Record<string, unknown> = {};
        runInNewContext(bundle.outputFiles[0]!.text, browser);
        expect(browser.answers).toMatchObject({
            instanceDir: '/opt/or3',
            fsRoot: '/opt/or3/.data/or3-storage',
            packageManager: 'npm',
        });
    });

    it('derives only selected local roles and keeps database credentials out of reviews and presets', () => {
        const local = {
            ...validRecommendedAnswers(),
            wizardMode: 'custom' as const,
            postgresDatabaseUrl: 'postgresql://postgres:fixture-db@127.0.0.1:58372/postgres',
            supabaseUrl: 'http://127.0.0.1:58371',
            supabaseAnonKey: 'fixture-anon',
            supabaseServiceRoleKey: 'fixture-service',
            supabaseBucket: 'private-files',
        };
        for (let mask = 0; mask < 8; mask++) {
            const auth = Boolean(mask & 1);
            const database = Boolean(mask & 2);
            const storage = Boolean(mask & 4);
            const answers: WizardAnswers = {
                ...local,
                authProvider: auth ? 'supabase' : 'basic-auth',
                syncProvider: database ? 'postgresql' : 'sqlite',
                storageProvider: storage ? 'supabase' : 'fs',
            };
            const result = validateAnswers(answers);
            expect(result.errors).toEqual([]);
            const { env, providerModules } = result.derived;
            const updates = deriveWizardOwnedEnvUpdates(env);
            expect(updates.OR3_POSTGRES_DATABASE_URL).toBe(database ? local.postgresDatabaseUrl : null);
            expect(updates.OR3_SUPABASE_URL).toBe(auth || storage ? local.supabaseUrl : null);
            expect(updates.OR3_SUPABASE_ANON_KEY).toBe(auth ? local.supabaseAnonKey : null);
            expect(updates.OR3_SUPABASE_SERVICE_ROLE_KEY).toBe(storage ? local.supabaseServiceRoleKey : null);
            expect(updates.OR3_SUPABASE_BUCKET).toBe(storage ? local.supabaseBucket : null);
            expect(providerModules.filter(id => id === 'or3-provider-supabase/nuxt')).toHaveLength(mask ? 1 : 0);
            const visible = getWizardSteps(answers).flatMap(step => visibleFieldKeys(step, answers));
            expect(visible.filter(key => key === 'supabaseUrl')).toHaveLength(auth || storage ? 1 : 0);
            expect(buildRedactedSummary(answers)).not.toContain('fixture-');
        }
        expect(ENV_KEY_CONTRACT.OR3_POSTGRES_DATABASE_URL).toMatchObject({ secret: true, adminWritable: false });
        expect(JSON.stringify(sanitizeAnswersForSession(local, false))).not.toContain('fixture-');
        const workspaceOnly = {
            ...validRecommendedAnswers(), syncEnabled: false, storageEnabled: false,
            syncProvider: 'postgresql' as const, postgresDatabaseUrl: local.postgresDatabaseUrl,
            storageProvider: 'supabase' as const,
        };
        expect(validateAnswers(workspaceOnly).errors).toEqual([]);
        const { env } = deriveEnvFromAnswers(workspaceOnly);
        expect(env.OR3_POSTGRES_DATABASE_URL).toBe(local.postgresDatabaseUrl);
        const prefilled = createDefaultAnswers({ instanceDir: '/tmp/or3', existingEnv: env });
        expect(prefilled).toMatchObject({ syncProvider: 'postgresql', postgresDatabaseUrl: local.postgresDatabaseUrl });
        expect(deriveEnvFromAnswers({ ...workspaceOnly, connectEnabled: true }).env.OR3_CONNECT_PROVIDER)
            .toBe('postgresql');
        expect(validateAnswers({ ...workspaceOnly, postgresDatabaseUrl: 'postgres://remote.invalid/db' })
            .issues).toContainEqual(expect.objectContaining({ stepId: 'provider-sync', field: 'postgresDatabaseUrl' }));
    });

    it('defaults blank provider modes and rejects unknown settings at final validation', () => {
        const prefill = (mode: string) => createDefaultAnswers({
            instanceDir: '/tmp/or3',
            existingEnv: {
                OR3_AUTH_PROVIDER: 'supabase', OR3_SYNC_PROVIDER: 'postgresql',
                NUXT_PUBLIC_STORAGE_PROVIDER: 'supabase',
                OR3_POSTGRES_DATABASE_URL: 'postgresql://localhost/workspaces',
                OR3_SUPABASE_URL: 'http://localhost:54321', OR3_SUPABASE_ANON_KEY: 'anon',
                OR3_SUPABASE_SERVICE_ROLE_KEY: 'service', OR3_SUPABASE_BUCKET: 'originals',
                OR3_ADMIN_PASSWORD: 'AdminPassword123',
                OR3_POSTGRES_CONNECTION: mode, OR3_SUPABASE_CONNECTION: mode,
                OR3_SUPABASE_STORAGE_TRANSFERS: mode,
            },
        });
        const local = prefill('  ');
        expect(validateAnswers(local).errors).toEqual([]);
        expect(local).toMatchObject({
            postgresConnection: 'local', supabaseConnection: 'local', supabaseStorageTransfers: 'standard',
        });
        const errors = validateAnswers(prefill('unknown')).errors.join();
        for (const key of ['OR3_POSTGRES_DATABASE_URL', 'OR3_SUPABASE_URL', 'OR3_SUPABASE_STORAGE_TRANSFERS']) {
            expect(errors).toContain(key);
        }
    });

    it('routes Supabase Storage without sync back to the provider switch', () => {
        const answers: WizardAnswers = {
            ...validRecommendedAnswers(), wizardMode: 'custom', syncProvider: 'postgresql',
            postgresDatabaseUrl: 'postgresql://localhost/workspaces', syncEnabled: false,
            storageProvider: 'supabase', supabaseUrl: 'http://localhost:54321',
            supabaseBucket: 'originals', supabaseServiceRoleKey: 'fixture-service',
        };
        const result = validateAnswers(answers);
        expect(result.ok).toBe(false);
        expect(result.issues).toContainEqual(expect.objectContaining({
            field: 'syncEnabled', stepId: 'providers', message: expect.stringContaining('Supabase Storage'),
        }));
        expect(validateAnswers({ ...answers, syncEnabled: true }).errors).toEqual([]);
        expect(validateAnswers({ ...answers, storageEnabled: false }).errors).toEqual([]);
    });

    it('requires explicit, independent TLS selections and keeps provider options scoped', () => {
        const answers: WizardAnswers = {
            ...validRecommendedAnswers(), wizardMode: 'custom', authProvider: 'supabase',
            syncProvider: 'postgresql', storageProvider: 'supabase', storageEnabled: true,
            postgresDatabaseUrl: 'postgresql://user:synthetic@db.example.test/app',
            supabaseUrl: 'https://api.example.test', supabaseAnonKey: 'anon',
            supabaseBucket: 'private', supabaseServiceRoleKey: 'service',
            supabaseOAuthProviders: 'google,github', supabaseStorageTransfers: 'direct',
            allAdvancedEnabled: true, limitsEnabled: true, limitsStorageProvider: 'postgresql',
        };
        expect(validateAnswers(answers).errors.join()).toContain('OR3_POSTGRES_DATABASE_URL');
        answers.postgresConnection = 'tls';
        expect(validateAnswers(answers).errors.join()).toContain('OR3_SUPABASE_URL');
        answers.supabaseConnection = 'tls';
        expect(validateAnswers(answers).errors).toEqual([]);
        expect(deriveEnvFromAnswers(answers).env).toMatchObject({
            OR3_SUPABASE_CONNECTION: 'tls', OR3_POSTGRES_CONNECTION: 'tls',
            OR3_SUPABASE_OAUTH_PROVIDERS: 'google,github', OR3_SUPABASE_STORAGE_TRANSFERS: 'direct',
        });
        for (const api of ['http://api.example.test', 'https://u:p@api.example.test', 'https://api.example.test/redirect']) {
            expect(validateAnswers({ ...answers, supabaseUrl: api }).errors.join()).toContain('OR3_SUPABASE_URL');
        }
        expect(validateAnswers({ ...answers, postgresDatabaseUrl: answers.postgresDatabaseUrl + '?sslmode=disable' })
            .errors.join()).toContain('OR3_POSTGRES_DATABASE_URL');
        expect(validateAnswers({ ...answers, syncProvider: 'sqlite' }).errors.join()).toContain('OR3_LIMITS_STORAGE_PROVIDER');
        const { env } = deriveEnvFromAnswers({ ...answers, authProvider: 'basic-auth', storageEnabled: false });
        expect(Object.keys(env).filter(key => key.startsWith('OR3_SUPABASE_'))).toEqual([]);
    });

    it('pins the optional package outside Docker and preserves explicit sibling builds', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-local-provider-'));
        try {
            const answers: WizardAnswers = {
                ...validRecommendedAnswers(), instanceDir: resolve(dir, 'chat'),
                wizardMode: 'custom', authProvider: 'supabase', syncProvider: 'postgresql',
                storageProvider: 'supabase',
            };
            const docker = { ...answers, deploymentTarget: 'docker' as const };
            const fields = getStepById(getWizardSteps(docker), 'providers').fields;
            const options = fields.flatMap(field => field.options?.map(option => option.value) ?? []);
            expect(options).not.toContain('postgresql');
            expect(options).not.toContain('supabase');
            expect(validateAnswers(docker).errors.join()).toContain('source installation');
            expect(validateAnswers(answers).issues.map(issue => issue.field)).toEqual(expect.arrayContaining([
                'supabaseUrl', 'supabaseAnonKey', 'supabaseServiceRoleKey', 'supabaseBucket', 'postgresDatabaseUrl',
            ]));
            const name = 'or3-provider-supabase';
            const registry = createDependencyInstallPlan(answers);
            expect(registry.packages).toEqual([name]);
            expect(registry.commands.bun).toBe('bun add or3-provider-supabase@0.1.0');
            expect(registry.commands.npm).toBe('npm install or3-provider-supabase@0.1.0');
            await mkdir(resolve(dir, name));
            expect(() => createDependencyInstallPlan(answers)).toThrow('Build the local sibling');
            await mkdir(resolve(dir, name, 'dist'), { recursive: true });
            await writeFile(resolve(dir, name, 'package.json'), JSON.stringify({
                name, exports: { './nuxt': { import: './dist/module.mjs' } },
            }));
            await writeFile(resolve(dir, name, 'dist/module.mjs'), 'throw new Error("do not evaluate")');
            const plan = createDependencyInstallPlan(answers);
            expect(plan.packages).toEqual([name]);
            expect(plan.commands.bun).toContain('file:../or3-provider-supabase');
            expect(plan.reasons[name]).toHaveLength(3);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('fails when fs root is not absolute', () => {
        const result = validateAnswers({
            ...validRecommendedAnswers(),
            storageAdvancedEnabled: true,
            fsRoot: './relative-path',
        });
        expect(result.ok).toBe(false);
        expect(result.errors.join('\n')).toContain('OR3_STORAGE_FS_ROOT must be an absolute path');
    });

    it('validates and derives secure public Docker settings', () => {
        const missingDomain = validateAnswers({
            ...validRecommendedAnswers(),
            deploymentTarget: 'docker',
            dockerExposure: 'public',
            publicDomain: '',
        });
        expect(missingDomain.errors.join('\n')).toContain(
            'A public domain is required'
        );

        const result = validateAnswers({
            ...validRecommendedAnswers(),
            deploymentTarget: 'docker',
            dockerExposure: 'public',
            publicDomain: 'chat.example.com',
        });
        expect(result.errors, result.errors.join('\n')).toHaveLength(0);
        expect(result.derived.env.OR3_PUBLIC_DOMAIN).toBe('chat.example.com');
        expect(result.derived.env.OR3_ALLOWED_ORIGINS).toBe(
            'https://chat.example.com'
        );
        expect(result.derived.env.OR3_FORCE_HTTPS).toBe('true');
        expect(result.derived.env.OR3_TRUST_PROXY).toBe('true');

        for (const publicDomain of [
            'server',
            '1.2.3.4',
            'chat.123',
            'chat.local',
            'chat.internal',
            'router.home.arpa',
        ]) {
            const invalid = validateAnswers({
                ...validRecommendedAnswers(),
                deploymentTarget: 'docker',
                dockerExposure: 'public',
                publicDomain,
            });
            expect(invalid.errors.join('\n')).toContain(
                'Public domain must be a hostname'
            );
        }
    });

    it('requires convex url when storage provider is convex', () => {
        const result = validateAnswers({
            ...validRecommendedAnswers(),
            syncEnabled: false,
            syncProvider: 'sqlite',
            storageEnabled: true,
            storageProvider: 'convex',
            convexUrl: undefined,
        });
        expect(result.ok).toBe(false);
        expect(result.errors.join('\n')).toContain(
            'VITE_CONVEX_URL is required when Convex provider is selected.'
        );
    });

    it('allows basic-auth with convex providers when convex url is set', () => {
        const result = validateAnswers({
            ...validRecommendedAnswers(),
            authProvider: 'basic-auth',
            syncEnabled: true,
            syncProvider: 'convex',
            storageEnabled: false,
            storageProvider: 'fs',
            convexUrl: 'https://demo-123.convex.cloud',
            convexSelfHostedAdminKey: 'prod:demo-123|server-deployment-key',
        });
        expect(result.errors, result.errors.join('\n')).toHaveLength(0);
        expect(result.ok).toBe(true);
    });

    it('redacts secret values in review output', () => {
        const summary = buildRedactedSummary(validRecommendedAnswers());
        expect(summary).toContain('OR3_BASIC_AUTH_JWT_SECRET=<redacted>');
        expect(summary).toContain('OR3_STORAGE_FS_TOKEN_SECRET=<redacted>');
        expect(summary).not.toContain('jwt-secret-jwt-secret');
    });

    // An independent limits backend must be installed and configured even
    // when it stores neither account workspaces nor object bytes.
    it.each(['sqlite', 'convex'] as const)(
        'prepares %s when selected only for rate limits',
        (provider) => {
            const answers: WizardAnswers = {
                ...validRecommendedAnswers(),
                syncProvider: provider === 'sqlite' ? 'convex' : 'sqlite',
                limitsEnabled: true,
                limitsStorageProvider: provider,
                allAdvancedEnabled: true,
                sqliteDriver: 'turso',
                sqliteTursoUrl: 'libsql://limits.example.com',
                sqliteTursoAuthToken: 'limits-database-token',
                convexUrl: 'https://limits.convex.cloud',
            };
            const derived = deriveEnvFromAnswers(answers);
            expect(derived.providerModules).toContain(`or3-provider-${provider}/nuxt`);
            expect(derived.env.OR3_LIMITS_STORAGE_PROVIDER).toBe(provider);
            const plan = createDependencyInstallPlan(answers);
            expect(plan.packages).toContain(`or3-provider-${provider}`);
            if (provider === 'sqlite') {
                expect(derived.env.OR3_SQLITE_DRIVER).toBe('turso');
                expect(derived.env.OR3_SQLITE_TURSO_URL).toBe(answers.sqliteTursoUrl);
                expect(plan.packages).toContain('libsql');
                expect(validateAnswers({ ...answers, sqliteTursoUrl: '' }).errors)
                    .toContain('OR3_SQLITE_TURSO_URL is required for Turso.');
            } else {
                expect(derived.env.VITE_CONVEX_URL).toBe(answers.convexUrl);
                expect(validateAnswers({ ...answers, convexUrl: '' }).errors)
                    .toContain('VITE_CONVEX_URL is required when Convex provider is selected.');
                expect(buildDeployPlan(answers).some((command) =>
                    command.args.includes('or3-provider-convex')
                )).toBe(true);
            }
            const inactive = { ...answers, limitsEnabled: false };
            expect(deriveEnvFromAnswers(inactive).providerModules)
                .not.toContain(`or3-provider-${provider}/nuxt`);
            expect(createDependencyInstallPlan(inactive).packages)
                .not.toContain(`or3-provider-${provider}`);
        }
    );

    it('leaves operator registration and extension policies intact on source updates', async () => {
        const instanceDir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-policy-'));
        const policies = [
            'OR3_AUTH_REGISTRATION_MODE=invite_only',
            'OR3_AUTH_AUTO_PROVISION=false',
            'OR3_PLUGIN_ZIP_INSTALL_ENABLED=false',
            'OR3_ADMIN_ALLOW_REBUILD=false',
        ];
        try {
            const file = resolve(instanceDir, '.env');
            await writeFile(file, [...policies, 'OR3_SITE_NAME=Old', ''].join('\n'));
            const result = await applyAnswers({
                ...validRecommendedAnswers(), instanceDir, wizardMode: 'custom',
                authProvider: 'supabase', supabaseUrl: 'http://localhost:54321',
                supabaseAnonKey: 'fixture-anon', or3SiteName: 'Updated',
            });
            const updated = (await readFile(file, 'utf8')).split('\n');
            expect(updated).toContain('OR3_SITE_NAME=Updated');
            expect(updated).toEqual(expect.arrayContaining(policies));
            expect(result.envUpdates.OR3_AUTH_REGISTRATION_MODE).toBeUndefined();
            expect(result.envUpdates.OR3_STORAGE_S3_ENDPOINT).toBeNull();
        } finally {
            await rm(instanceDir, { recursive: true, force: true });
        }
    });

    it('does not include convex backend-only admin jwt env in wizard-owned updates', () => {
        const answers = {
            ...validRecommendedAnswers(),
            authProvider: 'clerk' as const,
            clerkPublishableKey: 'pk_test_123',
            clerkSecretKey: 'sk_test_123',
            syncProvider: 'convex' as const,
            storageProvider: 'convex' as const,
            convexUrl: 'https://test.convex.cloud',
            convexClerkIssuerUrl: 'https://example.clerk.accounts.dev',
            convexAdminJwtSecret: 'convex-admin-secret-convex-admin-secret-123',
        };
        const { env } = deriveEnvFromAnswers(answers);
        const updates = deriveWizardOwnedEnvUpdates(env);

        expect(Object.keys(updates)).not.toContain('OR3_ADMIN_JWT_SECRET');
    });

    it('requires admin dashboard credentials when SSR auth is enabled', () => {
        const result = validateAnswers({
            ...validRecommendedAnswers(),
            adminUsername: undefined,
            adminPassword: undefined,
        });
        expect(result.ok).toBe(false);
        expect(result.errors.join('\n')).toContain(
            'OR3_ADMIN_USERNAME and OR3_ADMIN_PASSWORD are required when SSR auth is enabled.'
        );
    });

    it('warns instead of failing for legacy weak admin passwords', () => {
        const result = validateAnswers({
            ...validRecommendedAnswers(),
            adminUsername: 'admin',
            adminPassword: 'alllowercase123',
        });
        expect(result.ok).toBe(true);
        expect(result.warnings.join('\n')).toContain(
            'OR3_ADMIN_PASSWORD should contain at least one uppercase letter.'
        );
    });

    it('generates admin passwords that satisfy the shared policy', () => {
        const generated = generateAdminPassword(24);
        expect(generated).toHaveLength(24);
        expect(/[A-Z]/.test(generated)).toBe(true);
        expect(/[a-z]/.test(generated)).toBe(true);
        expect(/[0-9]/.test(generated)).toBe(true);
    });

    it('offers the supported templates and authentication providers', () => {
        const steps = getWizardSteps(validRecommendedAnswers());
        const presetStep = getStepById(steps, 'target');
        const providerStep = getStepById(steps, 'providers');
        const presetOptions = presetStep.fields.find(
            (field) => field.key === 'wizardMode'
        )?.options;
        expect(presetOptions?.map((option) => option.value)).toEqual(
            expect.arrayContaining([
                'personal-local',
                'preset-local',
                'preset-clerk-convex',
                'custom',
            ])
        );

        const authOptions = providerStep.fields.find(
            (field) => field.key === 'authProvider'
        )?.options;
        expect(authOptions?.map((option) => option.value)).toEqual([
            'basic-auth',
            'clerk',
            'supabase',
        ]);
    });

    it('reduces recommended self-host (local-dev) to setup, email, and review', () => {
        const answers = {
            ...validRecommendedAnswers(),
            wizardMode: 'preset-local' as const,
            deploymentTarget: 'local-dev' as const,
            targetAdvancedEnabled: false,
        };
        const visibleSteps = getWizardSteps(answers).filter(
            (step) => !step.canSkip?.(answers)
        );
        expect(visibleSteps.map((step) => step.id)).toEqual([
            'target',
            'provider-auth',
            'review',
        ]);
        expect(
            visibleFieldKeys(
                getStepById(visibleSteps, 'provider-auth'),
                answers
            )
        ).toEqual(['basicAuthBootstrapEmail']);
    });

    it('hides personal-local when cloudSetupEntry is set', () => {
        const answers = {
            ...validRecommendedAnswers(),
            cloudSetupEntry: true,
        };
        const presetStep = getStepById(getWizardSteps(answers), 'target');
        const values = (presetStep.fields[0]?.options ?? []).map(
            (option) => option.value
        );
        expect(values).not.toContain('personal-local');
        expect(values).toContain('preset-local');
    });

    it('requires a real administrator identity for legacy fast defaults', () => {
        const answers = {
            ...validRecommendedAnswers(),
            wizardMode: 'preset-local-fast' as const,
            targetAdvancedEnabled: false,
        };
        const visibleSteps = getWizardSteps(answers).filter(
            (step) => !step.canSkip?.(answers)
        );
        expect(visibleSteps.map((step) => step.id)).toEqual([
            'target',
            'provider-auth',
            'review',
        ]);
    });

    it('defaults fs storage under the instance .data directory', () => {
        const answers = createDefaultAnswers({
            instanceDir: '/opt/or3-chat',
        });
        expect(answers.fsRoot).toBe('/opt/or3-chat/.data/or3-storage');
        expect(answers.fsRoot).not.toContain('/tmp/');
    });

    it('reduces the recommended Docker wizard to setup, email, and review', () => {
        const answers = {
            ...validRecommendedAnswers(),
            wizardMode: 'preset-local' as const,
            deploymentTarget: 'docker' as const,
            dockerExposure: 'private' as const,
            targetAdvancedEnabled: false,
        };
        const visibleSteps = getWizardSteps(answers).filter(
            (step) => !step.canSkip?.(answers)
        );
        expect(visibleSteps.map((step) => step.id)).toEqual([
            'target',
            'provider-auth',
            'review',
        ]);
        expect(
            visibleFieldKeys(
                getStepById(visibleSteps, 'provider-auth'),
                answers
            )
        ).toEqual(['basicAuthBootstrapEmail']);
    });

    it('skips manual providers step for preset-clerk-convex mode', () => {
        const answers = {
            ...validRecommendedAnswers(),
            wizardMode: 'preset-clerk-convex' as const,
            authProvider: 'clerk' as const,
            syncProvider: 'convex' as const,
            storageProvider: 'convex' as const,
            clerkPublishableKey: 'pk_test_123',
            clerkSecretKey: 'sk_test_123',
            convexUrl: 'https://test.convex.cloud',
        };
        const steps = getWizardSteps(answers);
        const providersStep = getStepById(steps, 'providers');
        expect(providersStep.canSkip?.(answers)).toBe(true);
    });

    it('shows manual providers step for custom mode', () => {
        const answers = {
            ...validRecommendedAnswers(),
            wizardMode: 'custom' as const,
        };
        const steps = getWizardSteps(answers);
        const providersStep = getStepById(steps, 'providers');
        expect(providersStep.canSkip?.(answers)).toBe(false);
    });

    it('hides limits details when limits are disabled', () => {
        const answers = {
            ...validRecommendedAnswers(),
            allAdvancedEnabled: true,
            cloudAdvancedEnabled: true,
            limitsEnabled: false,
        };
        const steps = getWizardSteps(answers);
        const cloudStep = getStepById(steps, 'openrouter-limits-security');
        const keys = visibleFieldKeys(cloudStep, answers);

        expect(keys).toContain('limitsEnabled');
        expect(keys).not.toContain('requestsPerMinute');
        expect(keys).not.toContain('maxConversations');
        expect(keys).not.toContain('maxMessagesPerDay');
        expect(keys).not.toContain('limitsStorageProvider');
    });

    it('hides themesToInstall unless install-selected is chosen', () => {
        const answers = {
            ...validRecommendedAnswers(),
            allAdvancedEnabled: true,
            baseAdvancedEnabled: true,
            themeInstallMode: 'use-existing' as const,
        };
        const themesStep = getStepById(getWizardSteps(answers), 'themes');
        expect(visibleFieldKeys(themesStep, answers)).not.toContain('themesToInstall');

        const installSelectedAnswers = {
            ...answers,
            themeInstallMode: 'install-selected' as const,
        };
        expect(visibleFieldKeys(themesStep, installSelectedAnswers)).toContain(
            'themesToInstall'
        );
    });

    it('hides forwardedForHeader when trustProxy is false', () => {
        const answers = {
            ...validRecommendedAnswers(),
            allAdvancedEnabled: true,
            cloudAdvancedEnabled: true,
            trustProxy: false,
        };
        const cloudStep = getStepById(getWizardSteps(answers), 'openrouter-limits-security');
        expect(visibleFieldKeys(cloudStep, answers)).not.toContain('forwardedForHeader');

        const proxiedAnswers = {
            ...answers,
            trustProxy: true,
        };
        expect(visibleFieldKeys(cloudStep, proxiedAnswers)).toContain(
            'forwardedForHeader'
        );
    });

    it('hides workspace store detail fields when accounts and sync are disabled', () => {
        const answers = {
            ...validRecommendedAnswers(),
            targetAdvancedEnabled: true,
            ssrAuthEnabled: false,
            syncEnabled: false,
        };
        const syncStep = getStepById(getWizardSteps(answers), 'provider-sync');
        expect(visibleFieldKeys(syncStep, answers)).toEqual([]);
    });

    it('places Clerk + Convex connection step before AI/limits/security', () => {
        const steps = getWizardSteps({
            ...validRecommendedAnswers(),
            authProvider: 'clerk',
            syncProvider: 'convex',
            storageProvider: 'convex',
        });

        const convexIndex = steps.findIndex((step) => step.id === 'convex-env');
        const openRouterIndex = steps.findIndex(
            (step) => step.id === 'openrouter-limits-security'
        );

        expect(convexIndex).toBeGreaterThan(-1);
        expect(openRouterIndex).toBeGreaterThan(-1);
        expect(convexIndex).toBeLessThan(openRouterIndex);
    });

    it('does not validate limits numeric bounds when limits are disabled', () => {
        const result = validateAnswers({
            ...validRecommendedAnswers(),
            limitsEnabled: false,
            requestsPerMinute: 0,
            maxConversations: -10,
            maxMessagesPerDay: -100,
        });
        expect(result.ok).toBe(true);
        expect(result.errors).toHaveLength(0);
    });

    it('still validates limits numeric bounds when limits are enabled', () => {
        const result = validateAnswers({
            ...validRecommendedAnswers(),
            allAdvancedEnabled: true,
            cloudAdvancedEnabled: true,
            limitsEnabled: true,
            requestsPerMinute: 0,
        });
        expect(result.ok).toBe(false);
        expect(result.errors.join('\n')).toContain(
            'OR3_REQUESTS_PER_MINUTE must be >= 1.'
        );
    });

    it('uses per-section advanced toggles inside provider steps', () => {
        const answers = {
            ...validRecommendedAnswers(),
            targetAdvancedEnabled: true,
            authAdvancedEnabled: false,
        };
        const providerAuthStep = getStepById(getWizardSteps(answers), 'provider-auth');
        const hiddenAdvanced = visibleFieldKeys(providerAuthStep, answers);
        expect(hiddenAdvanced).toContain('authAdvancedEnabled');
        expect(hiddenAdvanced).toContain('basicAuthBootstrapEmail');
        expect(hiddenAdvanced).not.toContain('basicAuthJwtSecret');
        expect(hiddenAdvanced).not.toContain('basicAuthBootstrapPassword');
        expect(hiddenAdvanced).not.toContain('basicAuthAccessTtlSeconds');

        const enabledAdvanced = {
            ...answers,
            authAdvancedEnabled: true,
        };
        const shownAdvanced = visibleFieldKeys(providerAuthStep, enabledAdvanced);
        expect(shownAdvanced).toContain('basicAuthJwtSecret');
        expect(shownAdvanced).toContain('basicAuthBootstrapPassword');
        expect(shownAdvanced).toContain('basicAuthAccessTtlSeconds');

        const stepIds = getWizardSteps(enabledAdvanced).map((step) => step.id);
        expect(stepIds).not.toContain('advanced-gates');
    });

    it('keeps existing provider locations through prefill and apply without requiring re-entry', async () => {
        const existing = {
            OR3_BASIC_AUTH_DB_PATH: '/data/people.sqlite',
            OR3_SQLITE_DB_PATH: '/data/workspace.sqlite',
            OR3_STORAGE_FS_ROOT: '/data/originals',
        };
        const defaults = validRecommendedAnswers();
        const env = { ...deriveEnvFromAnswers(defaults).env, ...existing };
        for (const locations of [existing, {
            NUXT_PUBLIC_STORAGE_PROVIDER: 's3',
            OR3_STORAGE_S3_ENDPOINT: 'https://objects.example.test',
            OR3_STORAGE_S3_BUCKET: 'originals',
            OR3_STORAGE_S3_KEY_PREFIX: 'tenant/files',
            OR3_STORAGE_S3_FORCE_PATH_STYLE: 'true',
            OR3_STORAGE_S3_ACCESS_KEY_ID: 'fixture-id',
            OR3_STORAGE_S3_SECRET_ACCESS_KEY: 'fixture-secret',
        }]) {
            const answers = createDefaultAnswers({
                instanceDir: defaults.instanceDir, existingEnv: { ...env, ...locations },
            });
            const result = await applyAnswers(answers, { dryRun: true });
            expect(result.envUpdates).toMatchObject(locations);
        }
        const fresh = createDefaultAnswers({ instanceDir: defaults.instanceDir });
        const unchanged = createDefaultAnswers({
            instanceDir: fresh.instanceDir, existingEnv: deriveEnvFromAnswers(fresh).env,
        });
        expect(unchanged).toMatchObject({
            authAdvancedEnabled: false, syncAdvancedEnabled: false, storageAdvancedEnabled: false,
        });
    });

    it('shows effective defaults in review output when advanced fields are skipped', () => {
        const summary = buildRedactedSummary({
            ...validRecommendedAnswers(),
            cloudAdvancedEnabled: false,
            allAdvancedEnabled: false,
            requestsPerMinute: 999,
            limitsEnabled: true,
        });
        expect(summary).toContain('OR3_REQUESTS_PER_MINUTE=20');
        expect(summary).not.toContain('OR3_REQUESTS_PER_MINUTE=999');
    });
});

describe('or3 cloud wizard apply', () => {
    it('includes convex dev --once command in deploy plan when convex is selected', () => {
        const plan = buildDeployPlan({
            ...validRecommendedAnswers(),
            packageManager: 'bun',
            deploymentTarget: 'local-dev',
            syncEnabled: true,
            syncProvider: 'convex',
        });
        const commands = plan.map(
            (command) => `${command.command} ${command.args.join(' ')}`
        );
        expect(commands).toContain('bun run dev');
        expect(commands).toContain('bun x or3-provider-convex init');
        expect(commands).toContain('bun x convex dev --once');
    });

    it('skips convex dev --once for self-hosted convex setups', () => {
        const plan = buildDeployPlan({
            ...validRecommendedAnswers(),
            packageManager: 'bun',
            deploymentTarget: 'local-dev',
            syncEnabled: true,
            syncProvider: 'convex',
            storageEnabled: true,
            storageProvider: 'convex',
            convexUrl: 'http://self-hosted.convex.local',
            convexSelfHostedAdminKey: 'convex-local|test-admin-key',
        });
        const commands = plan.map(
            (command) => `${command.command} ${command.args.join(' ')}`
        );
        expect(commands).toContain('bun x or3-provider-convex init');
        expect(commands).not.toContain('bun x convex dev --once');
    });

    it('does not include convex scaffold/dev steps when convex is not selected', () => {
        const plan = buildDeployPlan({
            ...validRecommendedAnswers(),
            deploymentTarget: 'local-dev',
            syncEnabled: true,
            syncProvider: 'sqlite',
            storageEnabled: true,
            storageProvider: 'fs',
        });
        const commands = plan.map(
            (command) => `${command.command} ${command.args.join(' ')}`
        );
        expect(commands).not.toContain('bun x or3-provider-convex init');
        expect(commands).not.toContain('bun x convex dev --once');
    });

    it('builds npm-native local commands without Bun', () => {
        const plan = buildDeployPlan({
            ...validRecommendedAnswers(),
            packageManager: 'npm',
            deploymentTarget: 'local-dev',
        });
        const commands = plan.map(
            (command) => `${command.command} ${command.args.join(' ')}`
        );
        expect(commands).toContain('npm install');
        expect(commands.at(-1)).toBe(formatStartCommand('npm'));
        expect(commands.every((command) => !command.includes('bun'))).toBe(true);
    });

    it('gives the same start command in every setup surface', () => {
        for (const packageManager of ['bun', 'npm'] as const) {
            const start = formatStartCommand(packageManager);
            expect(start).toBe(`${packageManager} run dev`);
            expect(buildCheatSheetLines({ packageManager }).join('\n')).toContain(start);
            expect(buildApplyOnlySuccessBody(false, packageManager)).toContain(start);
        }
    });

    it('builds private and public Docker Compose commands', () => {
        const privatePlan = buildDeployPlan({
            ...validRecommendedAnswers(),
            deploymentTarget: 'docker',
            dockerExposure: 'private',
        });
        expect(privatePlan[0]?.args).toEqual([
            'compose',
            '-f',
            'compose.yaml',
            'up',
            '--build',
            '-d',
            '--wait',
            '--wait-timeout',
            '120',
        ]);

        const publicPlan = buildDeployPlan({
            ...validRecommendedAnswers(),
            deploymentTarget: 'docker',
            dockerExposure: 'public',
            publicDomain: 'chat.example.com',
        });
        expect(publicPlan[0]?.args).toEqual([
            'compose',
            '-f',
            'compose.yaml',
            '-f',
            'compose.public.yaml',
            'up',
            '--build',
            '-d',
            '--wait',
            '--wait-timeout',
            '120',
        ]);
    });

    it('keeps Docker volumes scoped to each generated project', async () => {
        const compose = await readFile(resolve(process.cwd(), 'compose.yaml'), 'utf8');
        const publicCompose = await readFile(
            resolve(process.cwd(), 'compose.public.yaml'),
            'utf8'
        );

        expect(compose).not.toMatch(/^name:/m);
        expect(compose).not.toContain('name: or3-data');
        expect(publicCompose).not.toContain('name: or3-caddy');
    });

    it('rejects invalid package manager values', async () => {
        expect(() => parseInstallPackageManager('pnpm')).toThrow(
            'Invalid package manager'
        );

        const answers = validRecommendedAnswers();
        const plan = createDependencyInstallPlan(answers);
        await expect(
            executeDependencyInstallPlan(answers, plan, {
                enabled: true,
                dryRun: true,
                packageManager: 'pnpm' as never,
            })
        ).rejects.toThrow('Invalid package manager');
    });

    it('pins registry provider installs to release-qualified versions', async () => {
        const instanceDir = await mkdtemp(
            resolve(tmpdir(), 'or3-wizard-registry-provider-')
        );
        const plan = createDependencyInstallPlan({
            ...validRecommendedAnswers(),
            instanceDir,
        });
        expect(plan.commands.npm).toContain(
            'or3-provider-basic-auth@0.0.25'
        );
        expect(plan.commands.npm).toContain('or3-provider-fs@0.0.22');
        expect(plan.commands.npm).toContain('or3-provider-sqlite@0.0.43');
    });

    it('keeps installed release-qualified provider plugins valid JavaScript', async () => {
        const instanceDir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-plugin-'));
        const packageDir = resolve(instanceDir, 'node_modules/or3-provider-fs');
        const pluginDir = resolve(packageDir, 'dist/runtime/server/plugins');
        // Track the qualified version: an outdated one makes the wizard run a
        // real registry install instead of keeping the installed package.
        const version = QUALIFIED_PROVIDER_VERSIONS['or3-provider-fs'];
        await mkdir(pluginDir, { recursive: true });
        await writeFile(resolve(instanceDir, 'package.json'), JSON.stringify({
            dependencies: { 'or3-provider-fs': version },
        }));
        await writeFile(resolve(packageDir, 'package.json'), JSON.stringify({
            name: 'or3-provider-fs', version,
        }));
        const plugin = await readFile(
            resolve(process.cwd(), 'node_modules/or3-provider-fs/dist/runtime/server/plugins/register.js'),
            'utf8'
        );
        const pluginPath = resolve(pluginDir, 'register.js');
        await writeFile(pluginPath, plugin);
        const answers = { ...validRecommendedAnswers(), instanceDir };
        const plan = createDependencyInstallPlan(answers);
        await executeDependencyInstallPlan(answers, {
            ...plan, packages: ['or3-provider-fs'],
        }, { enabled: true, packageManager: 'bun' });
        await expect(transform(await readFile(pluginPath, 'utf8'), {
            loader: 'js', logLevel: 'silent',
        })).resolves.toBeDefined();
    });

    it('uses local provider package specs when sibling workspaces exist', async () => {
        const sandboxDir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-local-provider-'));
        const chatDir = resolve(sandboxDir, 'or3-chat');
        await mkdir(chatDir, { recursive: true });

        for (const packageName of [
            'or3-provider-basic-auth',
            'or3-provider-fs',
            'or3-provider-sqlite',
        ]) {
            const providerDir = resolve(sandboxDir, packageName);
            await mkdir(providerDir, { recursive: true });
            await writeFile(
                resolve(providerDir, 'package.json'),
                JSON.stringify({ name: packageName, version: '0.0.0' }),
                'utf8'
            );
        }

        const answers = {
            ...validRecommendedAnswers(),
            instanceDir: chatDir,
        };
        const plan = createDependencyInstallPlan(answers);
        expect(plan.commands.bun).toContain('file:../or3-provider-basic-auth');
        expect(plan.commands.bun).toContain('file:../or3-provider-fs');
        expect(plan.commands.bun).toContain('file:../or3-provider-sqlite');
        expect(plan.commands.bun).toContain('better-sqlite3');
    });

    it('resolves local provider package specs from ancestor directories', async () => {
        const rootDir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-ancestor-provider-'));
        const instanceDir = resolve(rootDir, 'sandbox', 'bcx', 'or3-chat');
        await mkdir(instanceDir, { recursive: true });

        for (const packageName of [
            'or3-provider-basic-auth',
            'or3-provider-convex',
        ]) {
            const providerDir = resolve(rootDir, packageName);
            await mkdir(providerDir, { recursive: true });
            await writeFile(
                resolve(providerDir, 'package.json'),
                JSON.stringify({ name: packageName, version: '0.0.0' }),
                'utf8'
            );
        }

        const answers: WizardAnswers = {
            ...validRecommendedAnswers(),
            instanceDir,
            syncProvider: 'convex',
            storageEnabled: false,
            storageProvider: 'fs',
            convexUrl: 'https://demo-123.convex.cloud',
        };
        const plan = createDependencyInstallPlan(answers);

        expect(plan.commands.bun).toContain('file:../../../or3-provider-basic-auth');
        expect(plan.commands.bun).toContain('file:../../../or3-provider-convex');
    });

    it('merges env updates and preserves unrelated keys/comments', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-env-'));
        const envPath = resolve(dir, '.env');
        await writeFile(
            envPath,
            '# Existing comment\nKEEP_ME=value\nOR3_SITE_NAME=Old Name\n',
            'utf8'
        );

        await writeEnvFileDetailed(
            {
                OR3_SITE_NAME: 'New Name',
                KEEP_ME: null,
                NEW_KEY: '123',
            },
            { instanceDir: dir, envFile: '.env' }
        );

        const content = await readFile(envPath, 'utf8');
        expect(content).toContain('# Existing comment');
        expect(content).toContain('OR3_SITE_NAME="New Name"');
        expect(content).not.toContain('KEEP_ME=value');
        expect(content).toContain('NEW_KEY=123');
        expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    });

    it('tightens permissions when an unchanged env file already exists', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-env-permissions-'));
        const envPath = resolve(dir, '.env');
        await writeFile(envPath, 'OR3_SITE_NAME=OR3', 'utf8');
        await chmod(envPath, 0o644);

        const result = await writeEnvFileDetailed(
            { OR3_SITE_NAME: 'OR3' },
            { instanceDir: dir, envFile: '.env' }
        );

        expect(result.changed).toBe(false);
        expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    });

    it.each([true, false])('keeps dedicated Supabase erasure credentials with S3 (intake=%s)', async (intake) => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-dedicated-'));
        const envPath = resolve(dir, '.env');
        const answers: WizardAnswers = {
            ...validRecommendedAnswers(), instanceDir: dir, wizardMode: 'custom',
            authProvider: 'supabase', supabaseUrl: 'http://127.0.0.1:58371', supabaseAnonKey: 'fixture-anon',
            storageProvider: 's3', s3Region: 'us-west-2', s3Bucket: 'fixture-files',
            s3AccessKeyId: 'fixture-access', s3SecretAccessKey: 'fixture-secret',
        };
        try {
            await writeFile(envPath, [
                'OR3_SUPABASE_URL=http://127.0.0.1:58371/',
                'OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE=true',
                'OR3_ACCOUNT_DELETION_ENABLED=' + intake,
                'OR3_SUPABASE_SERVICE_ROLE_KEY=dedicated-fixture', '',
            ].join('\n'));
            const options = { dryRun: false, createBackup: false };
            const result = await applyAnswers(answers, options);
            const updated = await readFile(envPath, 'utf8');
            expect(updated).toContain('OR3_SUPABASE_SERVICE_ROLE_KEY=dedicated-fixture');
            expect(result.envUpdates).not.toHaveProperty('OR3_SUPABASE_SERVICE_ROLE_KEY');
            await expect(applyAnswers({ ...answers, supabaseUrl: 'http://127.0.0.1:58372' }, options))
                .rejects.toThrow(/dedicated Supabase/);
            expect(await readFile(envPath, 'utf8')).toBe(updated);
            await writeFile(envPath, updated.replace('DEDICATED_SUPABASE=true', 'DEDICATED_SUPABASE=false'));
            await applyAnswers(answers, options);
            expect(await readFile(envPath, 'utf8')).not.toContain('OR3_SUPABASE_SERVICE_ROLE_KEY=');
        } finally { await rm(dir, { recursive: true, force: true }); }
    });

    // Applying unrelated wizard settings must neither erase an operator's
    // cleanup opt-in nor enable cleanup on an installation without one.
    it.each([true, false])('preserves operator cleanup configuration when reapplying setup (configured=%s)', async (configured) => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-cleanup-env-'));
        const envPath = resolve(dir, '.env');
        const cleanup = 'OR3_STORAGE_FS_CLEANUP_NAMESPACE_ID=11111111-1111-4111-8111-111111111111\nOR3_STORAGE_RETENTION_WORKSPACES=workspace_a,workspace_b\n';
        try {
            await writeFile(envPath, `${configured ? cleanup : ''}OR3_SITE_NAME=Before\n`);
            for (const siteName of ['After', 'Reapplied']) {
                await applyAnswers({
                    ...validRecommendedAnswers(), instanceDir: dir,
                    fsRoot: resolve(dir, 'storage'), or3SiteName: siteName,
                }, { dryRun: false, createBackup: false });
                const content = await readFile(envPath, 'utf8');
                expect(content).toContain(`OR3_SITE_NAME=${siteName}`);
                if (configured) expect(content).toContain(cleanup);
                else {
                    expect(content).not.toContain('OR3_STORAGE_FS_CLEANUP_NAMESPACE_ID=');
                    expect(content).not.toContain('OR3_STORAGE_RETENTION_WORKSPACES=');
                }
            }
        } finally { await rm(dir, { recursive: true, force: true }); }
    });

    it('preserves blank lines and unrelated quoted entries when updating an env key', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-env-preserve-'));
        const envPath = resolve(dir, '.env');
        await writeFile(envPath, '# Keep\n\nKEEP="quoted value" # comment\nCHANGE=old\n');
        await writeEnvFileDetailed({ CHANGE: 'new' }, { instanceDir: dir });
        expect(await readFile(envPath, 'utf8')).toBe('# Keep\n\nKEEP="quoted value" # comment\nCHANGE=new\n');
    });

    it('serializes concurrent env writes and refuses stale expected contents', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-env-race-'));
        const envPath = resolve(dir, '.env');
        await writeFile(envPath, 'KEEP=original\n');
        await Promise.all([
            writeEnvFileDetailed({ FIRST: 'one' }, { instanceDir: dir }),
            writeEnvFileDetailed({ SECOND: 'two' }, { instanceDir: dir }),
        ]);
        const text = await readFile(envPath, 'utf8');
        expect(text).toContain('FIRST=one'); expect(text).toContain('SECOND=two');
        await expect(writeEnvFileDetailed({ KEEP: 'stale' }, { instanceDir: dir, expectedContent: 'KEEP=original\n' })).rejects.toThrow('revision_conflict');
        expect(await readFile(envPath, 'utf8')).toBe(text);
    });

    it('writes self-hosted convex runtime keys to .env.local for local-dev flows', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-env-local-convex-'));
        const result = await applyAnswers(
            {
                ...validRecommendedAnswers(),
                instanceDir: dir,
                envFile: '.env',
                deploymentTarget: 'local-dev',
                syncEnabled: true,
                syncProvider: 'convex',
                storageEnabled: true,
                storageProvider: 'convex',
                convexUrl: 'http://self-hosted.convex.local',
                convexSelfHostedAdminKey: 'convex-local|test-admin-key',
                convexSelfHostedSiteUrl: 'http://self-hosted.convex.local:3211',
            },
            { dryRun: false }
        );

        expect(result.writtenFiles).toContain(resolve(dir, '.env.local'));
        const envLocal = await readFile(resolve(dir, '.env.local'), 'utf8');
        expect(envLocal).toContain(
            'CONVEX_SELF_HOSTED_URL=http://self-hosted.convex.local'
        );
        expect(envLocal).toContain(
            'CONVEX_SELF_HOSTED_ADMIN_KEY=convex-local|test-admin-key'
        );
        expect(envLocal).toContain(
            'VITE_CONVEX_URL=http://self-hosted.convex.local'
        );
        expect(envLocal).toContain(
            'VITE_CONVEX_SITE_URL=http://self-hosted.convex.local:3211'
        );
        expect(envLocal).toContain(
            'OR3_CONVEX_ALLOW_INSECURE_HTTP=true'
        );
    });

    it('restores env and provider-module files after a failed post-apply install', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-rollback-'));
        const answers = {
            ...validRecommendedAnswers(),
            instanceDir: dir,
            deploymentTarget: 'local-dev' as const,
            authProvider: 'clerk' as const,
            syncProvider: 'convex' as const,
            storageProvider: 'convex' as const,
            clerkPublishableKey: 'pk_test_123',
            clerkSecretKey: 'sk_test_123',
            convexUrl: 'http://self-hosted.convex.local:3210',
            convexSelfHostedAdminKey: 'self-hosted-admin-key',
            convexSelfHostedSiteUrl: 'http://self-hosted.convex.local:3211',
        };

        const envPath = resolve(dir, '.env');
        const envLocalPath = resolve(dir, '.env.local');
        const providerModulesPath = resolve(dir, 'or3.providers.generated.json');

        await writeFile(envPath, 'OR3_SITE_NAME=Before\n', 'utf8');
        await writeFile(
            providerModulesPath,
            'export const or3ProviderModules = [\'or3-provider-basic-auth/nuxt\'];\n',
            'utf8'
        );

        const snapshots = await captureWizardRollbackSnapshots(answers);

        await writeFile(envPath, 'OR3_SITE_NAME=After\n', 'utf8');
        await writeFile(envLocalPath, 'VITE_CONVEX_URL=http://changed.local\n', 'utf8');
        await writeFile(
            providerModulesPath,
            'export const or3ProviderModules = [\'or3-provider-convex/nuxt\'];\n',
            'utf8'
        );

        await restoreWizardRollbackSnapshots(snapshots);

        await expect(readFile(envPath, 'utf8')).resolves.toBe('OR3_SITE_NAME=Before\n');
        await expect(readFile(providerModulesPath, 'utf8')).resolves.toBe(
            'export const or3ProviderModules = [\'or3-provider-basic-auth/nuxt\'];\n'
        );
        await expect(readFile(envLocalPath, 'utf8')).rejects.toMatchObject({
            code: 'ENOENT',
        });
    });

    it('strips wizard-only env vars before starting local dev', () => {
        const env = createCleanWizardDeployEnv({
            SSR_AUTH_ENABLED: 'false',
            OR3_WIZARD_ENABLE_INSTALL: '1',
            AUTH_PROVIDER: 'clerk',
            OR3_SITE_NAME: 'OR3',
            PATH: process.env.PATH,
        });

        expect(env.SSR_AUTH_ENABLED).toBeUndefined();
        expect(env.AUTH_PROVIDER).toBeUndefined();
        expect(env.OR3_WIZARD_ENABLE_INSTALL).toBeUndefined();
        expect(env.OR3_SITE_NAME).toBeUndefined();
        expect(env.PATH).toBe(process.env.PATH);
    });
});
