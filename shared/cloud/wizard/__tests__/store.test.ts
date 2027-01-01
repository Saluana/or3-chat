import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Or3CloudWizardApi } from '../api';
import { readSession, saveSession, saveStoredPreset, listStoredPresets } from '../store';
import type { WizardSession } from '../types';

// Filesystem boundary: permissive umask, simultaneous writers and failed replace
// must not disclose secrets, lose presets, or truncate the previous session.
const renameMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return { ...actual, rename: (...args: Parameters<typeof actual.rename>) => renameMock(...args) ?? actual.rename(...args) };
});
describe('wizard persistence', () => {
    let home: string;
    const session: WizardSession = { id: 'synthetic', createdAt: '', updatedAt: '', currentStepId: 'target', answers: { adminPassword: 'SyntheticSecret123' }, metadata: { includeSecrets: true } };
    beforeEach(async () => { home = await mkdtemp(`${tmpdir()}/or3-store-`); vi.stubEnv('OR3_CLOUD_WIZARD_HOME', home); renameMock.mockReset(); });
    afterEach(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });
    it('keeps secret session files and directories private', async () => {
        await saveSession(session);
        expect((await stat(`${home}/.or3-cloud/sessions/synthetic.json`)).mode & 0o777).toBe(0o600);
        expect((await stat(`${home}/.or3-cloud/sessions`)).mode & 0o777).toBe(0o700);
    });
    it('retains every distinct preset under concurrent saves', async () => {
        await Promise.all(Array.from({ length: 15 }, (_, n) => saveStoredPreset({ name: `preset-${n}`, createdAt: '', answers: {} })));
        expect(await listStoredPresets()).toHaveLength(15);
    });
    it('keeps the original credentials through a failed target rename, reconciliation and retry', async () => {
        const api = new Or3CloudWizardApi();
        const settings = (project: string, port: number) => [
            'OR3_AUTH_PROVIDER=supabase',
            'OR3_SYNC_PROVIDER=sqlite',
            'NUXT_PUBLIC_STORAGE_PROVIDER=supabase',
            'OR3_SUPABASE_URL=http://localhost:' + port,
            'OR3_SUPABASE_BUCKET=originals',
            'OR3_SUPABASE_ANON_KEY=' + project + '-anon',
            'OR3_SUPABASE_SERVICE_ROLE_KEY=' + project + '-service',
            'OR3_AUTH_INVITE_TOKEN_SECRET=' + project.repeat(48),
            'OR3_ADMIN_PASSWORD=FixturePassword123!' + project, '',
        ].join('\n');
        await writeFile(home + '/.env', settings('a', 54321));
        await writeFile(home + '/.env.local', settings('b', 54322));
        const { id } = await api.createSession({ instanceDir: home });
        const before = await readSession(id);
        renameMock.mockRejectedValueOnce(new Error('simulated rename failure'));
        await expect(api.submitAnswers(id, { envFile: '.env.local' })).rejects.toThrow('simulated rename failure');
        expect(await readSession(id)).toEqual(before);
        const original = {
            envFile: '.env', supabaseServiceRoleKey: 'a-service', supabaseAnonKey: 'a-anon',
            basicAuthInviteTokenSecret: 'a'.repeat(48), adminPassword: 'FixturePassword123!a',
        };
        expect((await api.getSession(id, { includeSecrets: true })).answers).toMatchObject(original);
        expect((await api.resumeSession(id)).answers).toMatchObject(original);
        expect((await api.submitAnswers(id, { envFile: '.env' })).answers).toMatchObject(original);
        await api.apply(id, { dryRun: false, createBackup: false });
        const saved = await readFile(home + '/.env', 'utf8');
        expect(saved).toContain('OR3_SUPABASE_SERVICE_ROLE_KEY=a-service');
        for (const value of ['b-service', 'b-anon', 'b'.repeat(48), 'FixturePassword123!b']) {
            expect(saved).not.toContain(value);
        }
        expect(await readFile(home + '/.env.local', 'utf8')).toBe(settings('b', 54322));
    });
    it('publishes committed credentials even when the last-session pointer fails', async () => {
        const api = new Or3CloudWizardApi();
        const { id } = await api.createSession({ instanceDir: home });
        renameMock.mockImplementationOnce(() => undefined).mockRejectedValueOnce(new Error('pointer failed'));
        await expect(api.submitAnswers(id, { adminPassword: 'CommittedPassword123!' })).rejects.toThrow('pointer failed');
        const committed = await api.getSession(id, { includeSecrets: true });
        expect(committed.answers.adminPassword).toBe('CommittedPassword123!');
    });
    it.each(['revision', 'path'])('refuses stale credentials after an external %s change and reloads on resume', async change => {
        const api = new Or3CloudWizardApi();
        const { id } = await api.createSession({ instanceDir: home });
        const disk = await readSession(id);
        if (change === 'revision') disk.metadata.revision = 'external';
        else disk.answers.envFile = '.env.local';
        await saveSession(disk);
        await writeFile(home + '/' + disk.answers.envFile, 'OR3_ADMIN_PASSWORD=ExternalPassword123!\n');
        await expect(api.getSession(id, { includeSecrets: true })).rejects.toThrow(/Resume setup/);
        expect((await api.resumeSession(id)).answers.adminPassword).toBe('ExternalPassword123!');
    });
    it('keeps the previous file if replacement fails', async () => {
        await saveSession(session);
        renameMock.mockRejectedValueOnce(new Error('simulated rename failure'));
        await expect(saveSession({ ...session, currentStepId: 'new' })).rejects.toThrow('simulated rename failure');
        expect(JSON.parse(await readFile(`${home}/.or3-cloud/sessions/synthetic.json`, 'utf8')).currentStepId).toBe('target');
    });
});
