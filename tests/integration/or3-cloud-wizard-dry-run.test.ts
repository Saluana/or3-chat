import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultAnswers } from '../../shared/cloud/wizard/catalog';
import { saveStoredPreset } from '../../shared/cloud/wizard/store';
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

    it.each([true, false])('keeps Connect persistence and account limits on a rename (override=%s)', async override => {
        const api = new Or3CloudWizardApi();
        const existingEnvMap = {
            OR3_AUTH_PROVIDER: 'supabase',
            OR3_SUPABASE_URL: 'http://localhost:54321',
            OR3_SUPABASE_ANON_KEY: 'fixture-anon',
            OR3_SYNC_PROVIDER: 'postgresql',
            OR3_POSTGRES_DATABASE_URL: 'postgresql://localhost/workspaces',
            OR3_STORAGE_FS_TOKEN_SECRET: 'fixture-files-'.repeat(3),
            OR3_ADMIN_PASSWORD: 'FixturePassword123!',
            OR3_CONNECT_ENABLED: 'true',
            OR3_CONNECT_PUBLIC_URL: 'https://chat.example.test',
            OR3_CONNECT_HOSTNAME_SUFFIX: 'connect.example.test',
            OR3_CONNECT_CLOUDFLARE_API_TOKEN: 'fixture-token',
            OR3_CONNECT_ENCRYPTION_KEY: 'fixture-key-'.repeat(4),
            ...(override ? { OR3_CONNECT_PROVIDER: 'sqlite' } : {}),
            OR3_CONNECT_MAX_COMPUTERS: '1',
            OR3_CONNECT_CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
            OR3_CONNECT_CLOUDFLARE_ZONE_ID: 'b'.repeat(32),
            OR3_LOGO_URL: 'https://chat.example.test/logo.svg',
            OR3_FAVICON_URL: 'https://chat.example.test/icon.png',
        };
        const session = await api.createSession({ instanceDir: wizardHome, existingEnvMap });
        await api.submitAnswers(session.id, { or3SiteName: 'Renamed' });
        const plan = await api.apply(session.id, { dryRun: true });
        expect(plan.envUpdates).toMatchObject({
            OR3_CONNECT_PROVIDER: override ? 'sqlite' : 'postgresql',
            OR3_CONNECT_MAX_COMPUTERS: '1',
            OR3_CONNECT_CLOUDFLARE_ACCOUNT_ID: existingEnvMap.OR3_CONNECT_CLOUDFLARE_ACCOUNT_ID,
            OR3_CONNECT_CLOUDFLARE_ZONE_ID: existingEnvMap.OR3_CONNECT_CLOUDFLARE_ZONE_ID,
            OR3_LOGO_URL: existingEnvMap.OR3_LOGO_URL,
            OR3_FAVICON_URL: existingEnvMap.OR3_FAVICON_URL,
        });
        expect(plan.providerModules.includes('or3-provider-sqlite/nuxt')).toBe(override);
        await api.submitAnswers(session.id, { connectAdvancedEnabled: false, baseAdvancedEnabled: false });
        const reset = await api.apply(session.id, { dryRun: true });
        expect(reset.envUpdates).toMatchObject({
            OR3_CONNECT_PROVIDER: 'postgresql', OR3_CONNECT_MAX_COMPUTERS: '3',
            OR3_LOGO_URL: null, OR3_FAVICON_URL: null,
        });
    });

    it('preserves cloud policies on a site rename until explicitly reset', async () => {
        const envPath = resolve(wizardHome, '.env');
        const policy = [
            'OR3_LIMITS_STORAGE_PROVIDER=postgresql',
            'OR3_MAX_MESSAGES_PER_DAY=100',
            'OR3_OPENROUTER_REQUIRE_USER_KEY=true',
            'OR3_ALLOWED_ORIGINS=https://app.example.test',
        ];
        await writeFile(envPath, [
            'SSR_AUTH_ENABLED=true',
            'OR3_AUTH_PROVIDER=supabase',
            'OR3_SUPABASE_URL=http://localhost:54321',
            'OR3_SUPABASE_ANON_KEY=fixture-anon',
            'OR3_SYNC_PROVIDER=postgresql',
            'OR3_POSTGRES_DATABASE_URL=postgresql://localhost/workspaces',
            'OR3_STORAGE_FS_TOKEN_SECRET=' + 'fixture-files-'.repeat(3),
            'OR3_ADMIN_PASSWORD=FixturePassword123!',
            ...policy, '',
        ].join('\n'));
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({ instanceDir: wizardHome });
        await api.submitAnswers(session.id, { or3SiteName: 'Renamed' });
        await api.apply(session.id, { dryRun: false, createBackup: false });
        const saved = await readFile(envPath, 'utf8');
        expect(saved).toContain('OR3_SITE_NAME=Renamed');
        for (const entry of policy) expect(saved).toContain(entry);
        expect(session.answers.cloudAdvancedEnabled).toBe(true);

        await api.submitAnswers(session.id, { cloudAdvancedEnabled: false });
        const reset = await api.apply(session.id, { dryRun: true });
        expect(reset.envUpdates).toMatchObject({
            OR3_LIMITS_STORAGE_PROVIDER: null,
            OR3_MAX_MESSAGES_PER_DAY: '0',
            OR3_OPENROUTER_REQUIRE_USER_KEY: 'false',
            OR3_ALLOWED_ORIGINS: null,
        });
    });

    it('blocks carrying a prefilled Supabase service key or changing Auth across origins when transitioning from S3', async () => {
        const dir = await mkdtemp(resolve(tmpdir(), 'or3-wizard-supabase-origin-'));
        const envPath = resolve(dir, '.env');
        const initialEnv = [
            'SSR_AUTH_ENABLED=true',
            'OR3_AUTH_PROVIDER=supabase',
            'OR3_SYNC_ENABLED=true',
            'OR3_SYNC_PROVIDER=sqlite',
            'NUXT_PUBLIC_STORAGE_ENABLED=true',
            'NUXT_PUBLIC_STORAGE_PROVIDER=s3',
            'OR3_STORAGE_S3_REGION=us-west-2',
            'OR3_STORAGE_S3_BUCKET=fixture-files',
            'OR3_STORAGE_S3_ACCESS_KEY_ID=fixture-access',
            'OR3_STORAGE_S3_SECRET_ACCESS_KEY=fixture-secret',
            'OR3_SUPABASE_URL=http://127.0.0.1:58371',
            'OR3_SUPABASE_ANON_KEY=project-a-anon',
            'OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE=true',
            'OR3_SUPABASE_SERVICE_ROLE_KEY=project-a-service-key',
            'OR3_ADMIN_USERNAME=admin',
            'OR3_ADMIN_PASSWORD=fixture-admin-password-123',
            '',
        ].join('\n');
        try {
            await writeFile(envPath, initialEnv);
            const api = new Or3CloudWizardApi();
            const session = await api.createSession({ instanceDir: dir, prefillFromEnv: true });
            // Change both Storage and the shared API origin in a single patch.
            await api.submitAnswers(session.id, {
                wizardMode: 'custom',
                storageProvider: 'supabase',
                supabaseUrl: 'http://127.0.0.1:58372',
                supabaseBucket: 'project-b-bucket',
            });
            await api.resumeSession(session.id);
            await expect(api.apply(session.id, { dryRun: false, createBackup: false }))
                .rejects.toThrow(/OR3_SUPABASE_SERVICE_ROLE_KEY/);
            await api.submitAnswers(session.id, { supabaseServiceRoleKey: 'project-b-service-key' });
            await expect(api.apply(session.id, { dryRun: false, createBackup: false }))
                .rejects.toThrow(/dedicated Supabase/);
            expect(await readFile(envPath, 'utf8')).toBe(initialEnv);

            // Also reject removing/switching Supabase Auth while dedicated erasure is still enabled.
            const authSwitch = await api.createSession({ instanceDir: dir, prefillFromEnv: true });
            await api.submitAnswers(authSwitch.id, {
                wizardMode: 'custom',
                authProvider: 'basic-auth',
                basicAuthJwtSecret: 'b'.repeat(48),
                basicAuthRefreshSecret: 'c'.repeat(48),
                basicAuthBootstrapEmail: 'admin@example.com',
                basicAuthBootstrapPassword: 'ExamplePassword123',
            });
            await expect(api.apply(authSwitch.id, { dryRun: false, createBackup: false }))
                .rejects.toThrow(/dedicated Supabase/);
            expect(await readFile(envPath, 'utf8')).toBe(initialEnv);

            // A stale form may resubmit the old key after the URL was saved.
            await api.submitAnswers(session.id, { supabaseServiceRoleKey: 'project-a-service-key' });
            await writeFile(envPath, initialEnv.replace('DEDICATED_SUPABASE=true', 'DEDICATED_SUPABASE=false'));
            await expect(api.apply(session.id, { dryRun: false, createBackup: false }))
                .rejects.toThrow(/new project/);
            expect(await readFile(envPath, 'utf8')).not.toContain('58372');

            // Providing project B's own service key allows switching once dedicated deletion is off.
            await api.submitAnswers(session.id, { supabaseServiceRoleKey: 'project-b-service-key' });
            await api.apply(session.id, { dryRun: false, createBackup: false });
            const migrated = await readFile(envPath, 'utf8');
            expect(migrated).toContain('OR3_SUPABASE_URL=http://127.0.0.1:58372');
            expect(migrated).toContain('OR3_SUPABASE_SERVICE_ROLE_KEY=project-b-service-key');
            expect(migrated).not.toContain('project-a-service-key');
        } finally { await rm(dir, { recursive: true, force: true }); }
    });

    it.each([
        ['folder', true], ['folder', false], ['file', true], ['file', false],
    ] as const)('keeps the selected destination when importing a preset from another %s (invitation key=%s)', async (kind, hasKey) => {
        const api = new Or3CloudWizardApi();
        const target = { instanceDir: wizardHome, envFile: '.env' as const };
        const other = kind === 'folder'
            ? { instanceDir: await mkdtemp(resolve(wizardHome, 'other-')), envFile: '.env' as const }
            : { instanceDir: wizardHome, envFile: '.env.local' as const };
        const settings = (project: string, port: number) => [
            'OR3_AUTH_PROVIDER=supabase',
            'OR3_SYNC_PROVIDER=sqlite',
            'NUXT_PUBLIC_STORAGE_PROVIDER=supabase',
            'OR3_SUPABASE_URL=http://localhost:' + port,
            'OR3_SUPABASE_ANON_KEY=' + project + '-anon',
            'OR3_SUPABASE_SERVICE_ROLE_KEY=' + project + '-service',
            'OR3_SUPABASE_BUCKET=' + project + '-files',
            'OR3_ADMIN_PASSWORD=FixturePassword123!',
            hasKey ? 'OR3_AUTH_INVITE_TOKEN_SECRET=' + project.repeat(48) : '', '',
        ].join('\n');
        const a = resolve(target.instanceDir, target.envFile);
        const b = resolve(other.instanceDir, other.envFile);
        await writeFile(a, settings('a', 54321));
        await writeFile(b, settings('b', 54322));
        const source = await api.createSession(other);
        await api.savePreset(source.id, 'other');
        const preset = await api.loadPreset('other');
        expect(preset.answers.instanceDir).toBeUndefined();
        expect(preset.answers.envFile).toBeUndefined();
        // Legacy presets saved the source paths alongside the provider settings.
        await saveStoredPreset({ ...preset, answers: { ...preset.answers, ...other } });
        const created = await api.createSession({ ...target, presetName: 'other' });
        const edited = await api.createSession(target);
        await api.submitAnswers(edited.id, { presetName: 'other' });
        for (const { id } of [created, edited]) {
            const { answers } = await api.getSession(id, { includeSecrets: true });
            expect(answers).toMatchObject({ ...target, supabaseUrl: 'http://localhost:54322', supabaseBucket: 'b-files' });
            expect(answers.supabaseServiceRoleKey).toBeUndefined();
            expect(answers.basicAuthInviteTokenSecret).toBe(hasKey ? 'a'.repeat(48) : undefined);
            await api.resumeSession(id);
            await expect(api.apply(id, { dryRun: false })).rejects.toThrow(/OR3_SUPABASE_SERVICE_ROLE_KEY/);
        }
        expect(await readFile(a, 'utf8')).toBe(settings('a', 54321));
        expect(await readFile(b, 'utf8')).toBe(settings('b', 54322));
    });

    it.each(['folder', 'file'])('binds invitation keys to the destination %s', async target => {
        const instanceDir = target === 'folder'
            ? await mkdtemp(resolve(tmpdir(), 'or3-instance-target-'))
            : wizardHome;
        const envFile = target === 'folder' ? '.env' : '.env.local';
        const origin = resolve(wizardHome, '.env');
        const destination = resolve(instanceDir, envFile);
        const settings = (name: string) => [
            'OR3_AUTH_INVITE_TOKEN_SECRET=' + name.repeat(48),
            'OR3_BASIC_AUTH_JWT_SECRET=' + name.repeat(40),
            'OR3_BASIC_AUTH_BOOTSTRAP_EMAIL=admin@example.com', '',
        ].join('\n');
        await writeFile(origin, settings('a'));
        await writeFile(destination, settings('b'));
        const api = new Or3CloudWizardApi();
        const session = await api.createSession({ instanceDir: wizardHome });
        await api.submitAnswers(session.id, { instanceDir, envFile });
        const switched = await api.resumeSession(session.id);
        expect(switched.answers.basicAuthInviteTokenSecret).toBe('b'.repeat(48));
        expect(switched.answers.basicAuthJwtSecret).toBe('b'.repeat(40));
        // An operator can rotate the destination key while the form is open.
        await writeFile(destination, settings('c'));
        await api.apply(session.id, { dryRun: false, createBackup: false });
        expect(await readFile(destination, 'utf8')).toContain('OR3_AUTH_INVITE_TOKEN_SECRET=' + 'c'.repeat(48));
        expect(await readFile(origin, 'utf8')).toBe(settings('a'));

        const fresh = await api.submitAnswers(session.id, { instanceDir: resolve(wizardHome, 'new') });
        expect(fresh.answers.basicAuthInviteTokenSecret).toHaveLength(48);
        expect(fresh.answers.basicAuthInviteTokenSecret).not.toBe('b'.repeat(48));
        expect(fresh.answers.basicAuthInviteTokenSecret).not.toBe('a'.repeat(48));
        const same = await api.submitAnswers(session.id, { instanceDir: fresh.answers.instanceDir + '/.' });
        expect(same.answers.basicAuthInviteTokenSecret).toBe(fresh.answers.basicAuthInviteTokenSecret);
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
