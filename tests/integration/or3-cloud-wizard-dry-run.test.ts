import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultAnswers } from '../../shared/cloud/wizard/catalog';
import { Or3CloudWizardApi } from '../../shared/cloud/wizard/api';

describe('or3 cloud wizard dry-run flows', () => {
    const previousWizardHome = process.env.OR3_CLOUD_WIZARD_HOME;
    let wizardHome = '';

    beforeEach(async () => {
        wizardHome = await mkdtemp(resolve(tmpdir(), 'or3-wizard-home-'));
        process.env.OR3_CLOUD_WIZARD_HOME = wizardHome;
    });

    afterEach(() => {
        process.env.OR3_CLOUD_WIZARD_HOME = previousWizardHome;
    });

    it.each(['existing', 'new'])('delivers generated first-run credentials in a private file for an %s directory', async (directory) => {
        const root = await mkdtemp(resolve(tmpdir(), 'or3-instance-login-'));
        const instanceDir = directory === 'new' ? resolve(root, 'new', 'chat') : root;
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({ presetName: 'recommended', instanceDir });
        await api.submitAnswers(session.id, { basicAuthBootstrapEmail: 'admin@example.com' });
        const applied = await api.apply(session.id, { dryRun: false });
        const hydrated = await api.getSession(session.id, { includeSecrets: true });
        const credentialsPath = resolve(instanceDir, '.or3-initial-credentials');
        const credentials = await readFile(credentialsPath, 'utf8');
        expect(applied.writtenFiles).toContain(credentialsPath);
        expect(credentials).toContain(`OR3_BASIC_AUTH_BOOTSTRAP_EMAIL=admin@example.com`);
        expect(credentials).toContain(`OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD=${hydrated.answers.basicAuthBootstrapPassword}`);
        expect(credentials).toContain(`OR3_ADMIN_PASSWORD=${hydrated.answers.adminPassword}`);
        expect((await stat(credentialsPath)).mode & 0o777).toBe(0o600);
        const persisted = await readFile(resolve(wizardHome, '.or3-cloud/sessions', `${session.id}.json`), 'utf8');
        expect(persisted).not.toContain(hydrated.answers.basicAuthBootstrapPassword);
    });

    it.each(['basic-auth', 'supabase'] as const)(
        'keeps the existing invitation key through %s setup and resume', async provider => {
            const api = new Or3CloudWizardApi();
            const secret = 'existing-invitation-key-'.repeat(2);
            const existingEnvMap = {
                OR3_AUTH_PROVIDER: provider,
                OR3_AUTH_INVITE_TOKEN_SECRET: secret,
                OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: 'owner@example.test',
                OR3_SUPABASE_URL: 'http://localhost:54321',
                OR3_SUPABASE_ANON_KEY: 'fixture-anon',
                OR3_STORAGE_FS_TOKEN_SECRET: 'fixture-files-'.repeat(3),
                OR3_ADMIN_USERNAME: 'owner',
                OR3_ADMIN_PASSWORD: 'FixturePassword123!',
            };
            const session = await api.createSession({ instanceDir: wizardHome, existingEnvMap });
            expect(session.answers.basicAuthInviteTokenSecret).toBeUndefined();
            await api.submitAnswers(session.id, { or3SiteName: 'Renamed' });
            await api.resumeSession(session.id, { existingEnvMap });
            const applied = await api.apply(session.id, { dryRun: true });
            expect(applied.envUpdates.OR3_AUTH_INVITE_TOKEN_SECRET).toBe(secret);
            expect((await api.review(session.id)).summary).not.toContain(secret);
            const path = resolve(wizardHome, '.or3-cloud/sessions', session.id + '.json');
            expect(await readFile(path, 'utf8')).not.toContain(secret);
        }
    );

    it('validates and applies dry-run for recommended preset', async () => {
        const instanceDir = await mkdtemp(resolve(tmpdir(), 'or3-instance-recommended-'));
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({
            presetName: 'recommended',
            instanceDir,
            envFile: '.env',
        });

        await api.submitAnswers(session.id, {
            basicAuthJwtSecret: 'jwt-secret-jwt-secret-jwt-secret-1234',
            basicAuthBootstrapEmail: 'admin@example.com',
            basicAuthBootstrapPassword: 'MyPassword123',
            fsTokenSecret: 'fs-secret-fs-secret-fs-secret-fs-secret',
            fsRoot: '/tmp/or3-storage',
            adminUsername: 'admin',
            adminPassword: 'AdminPass1234!',
        });

        const validation = await api.validate(session.id, { strict: true });
        expect(validation.ok).toBe(true);
        expect(validation.derived.env.AUTH_PROVIDER).toBe('basic-auth');
        expect(validation.derived.env.OR3_SYNC_ENABLED).toBe('true');
        expect(validation.derived.env.OR3_STORAGE_ENABLED).toBe('true');
        expect(validation.derived.env.NUXT_PUBLIC_STORAGE_PROVIDER).toBe('fs');
        expect(validation.derived.providerModules).toEqual([
            'or3-provider-basic-auth/nuxt',
            'or3-provider-fs/nuxt',
            'or3-provider-sqlite/nuxt',
        ]);

        const applyResult = await api.apply(session.id, { dryRun: true });
        expect(applyResult.dryRun).toBe(true);
        expect(applyResult.writtenFiles).toEqual([]);
    });

    it('validates and applies dry-run for legacy clerk+convex preset', async () => {
        const instanceDir = await mkdtemp(resolve(tmpdir(), 'or3-instance-legacy-'));
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({
            presetName: 'legacy-clerk-convex',
            instanceDir,
            envFile: '.env',
        });

        await api.submitAnswers(session.id, {
            clerkPublishableKey: 'pk_test_123',
            clerkSecretKey: 'sk_test_123',
            convexUrl: 'https://test.convex.cloud',
            convexSelfHostedAdminKey: 'prod:test-deployment|test-server-key',
            convexClerkIssuerUrl: 'https://clerk.example.com',
            convexAdminJwtSecret: 'convex-admin-secret',
            openrouterInstanceApiKey: 'or-instance-key',
            adminUsername: 'admin',
            adminPassword: 'AdminPass1234!',
        });

        const validation = await api.validate(session.id, { strict: true });
        expect(validation.ok).toBe(true);
        expect(validation.derived.env.AUTH_PROVIDER).toBe('clerk');
        expect(validation.derived.env.OR3_SYNC_PROVIDER).toBe('convex');
        expect(validation.derived.env.NUXT_PUBLIC_STORAGE_PROVIDER).toBe('convex');
        expect(validation.derived.env.VITE_CONVEX_URL).toBe(
            'https://test.convex.cloud'
        );
        expect(validation.derived.convexEnv.CLERK_ISSUER_URL).toBe(
            'https://clerk.example.com'
        );
        expect(validation.derived.providerModules).toEqual([
            'or3-provider-clerk/nuxt',
            'or3-provider-convex/nuxt',
        ]);

        const applyResult = await api.apply(session.id, { dryRun: true });
        expect(applyResult.dryRun).toBe(true);
        expect(applyResult.providerModules).toEqual([
            'or3-provider-clerk/nuxt',
            'or3-provider-convex/nuxt',
        ]);
    });

    it('does not persist secret answers to disk by default', async () => {
        const instanceDir = await mkdtemp(resolve(tmpdir(), 'or3-instance-secrets-'));
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({
            presetName: 'recommended',
            instanceDir,
            envFile: '.env',
        });

        await api.submitAnswers(session.id, {
            basicAuthJwtSecret: 'jwt-secret-jwt-secret-jwt-secret-1234',
            basicAuthBootstrapPassword: 'super-secret-password',
            fsTokenSecret: 'fs-secret-fs-secret-fs-secret-fs-secret',
        });

        const sessionPath = resolve(
            wizardHome,
            '.or3-cloud',
            'sessions',
            `${session.id}.json`
        );
        const persisted = JSON.parse(await readFile(sessionPath, 'utf8')) as {
            answers: Record<string, unknown>;
        };

        expect(persisted.answers.basicAuthJwtSecret).toBeUndefined();
        expect(persisted.answers.basicAuthBootstrapPassword).toBeUndefined();
        expect(persisted.answers.fsTokenSecret).toBeUndefined();

        const hydrated = await api.getSession(session.id, { includeSecrets: true });
        expect(hydrated.answers.basicAuthJwtSecret).toBe(
            'jwt-secret-jwt-secret-jwt-secret-1234'
        );
    });

    it('applies presets before explicit patch overrides', async () => {
        const instanceDir = await mkdtemp(resolve(tmpdir(), 'or3-instance-overrides-'));
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({
            presetName: 'recommended',
            instanceDir,
            envFile: '.env',
        });

        await api.submitAnswers(session.id, {
            presetName: 'legacy-clerk-convex',
            authProvider: 'basic-auth',
            syncProvider: 'sqlite',
        });

        const updated = await api.getSession(session.id, { includeSecrets: true });
        expect(updated.answers.presetName).toBe('legacy-clerk-convex');
        expect(updated.answers.authProvider).toBe('basic-auth');
        expect(updated.answers.syncProvider).toBe('sqlite');
        expect(updated.answers.storageProvider).toBe('convex');
    });

    it('supports skipping and enabling advanced settings per section', async () => {
        const instanceDir = await mkdtemp(resolve(tmpdir(), 'or3-instance-advanced-'));
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({
            presetName: 'recommended',
            instanceDir,
            envFile: '.env',
        });

        await api.submitAnswers(session.id, {
            allAdvancedEnabled: false,
            cloudAdvancedEnabled: false,
            requestsPerMinute: 999,
        });

        const skipped = await api.getSession(session.id, { includeSecrets: true });
        expect(skipped.answers.requestsPerMinute).toBe(20);

        await api.submitAnswers(session.id, {
            cloudAdvancedEnabled: true,
            requestsPerMinute: 55,
        });

        const enabled = await api.getSession(session.id, { includeSecrets: true });
        expect(enabled.answers.requestsPerMinute).toBe(55);

        await api.submitAnswers(session.id, {
            allAdvancedEnabled: true,
        });

        const expert = await api.getSession(session.id, { includeSecrets: true });
        expect(expert.answers.baseAdvancedEnabled).toBe(true);
        expect(expert.answers.authAdvancedEnabled).toBe(true);
        expect(expert.answers.syncAdvancedEnabled).toBe(true);
        expect(expert.answers.storageAdvancedEnabled).toBe(true);
        expect(expert.answers.cloudAdvancedEnabled).toBe(true);
    });
});
