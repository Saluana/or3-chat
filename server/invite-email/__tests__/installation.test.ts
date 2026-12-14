import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NitroRuntimeHooks } from 'nitropack';
import { createHooks } from 'hookable';
import { zipSync, strToU8 } from 'fflate';
import { applyChange, blockedReason, change, status } from '../installation';
import register from '../sender';

const db = vi.hoisted(() => ({ value: '', revision: 0 }));
vi.mock('../../secrets/registry', () => ({
    getActiveSecretStore: () => ({
        inspect: async () => ({ ref: { revision: db.revision }, state: db.value ? 'available' : 'deleted' }),
        resolve: async () => {
            if (!db.value) throw { code: 'not_found' };
            return { value: db.value, meta: { ref: { revision: db.revision } } };
        },
        put: async ({ value, expectedRevision }: { value: string; expectedRevision: number }) => {
            if (expectedRevision !== db.revision) throw { code: 'revision_conflict' };
            db.value = value;
            return { ref: { revision: ++db.revision } };
        },
        delete: async () => { db.value = ''; return { ref: { revision: ++db.revision } }; },
    }),
}));
const recipe = { kind: 'invite_email', schema: 1, id: 'or3.cloudflare-invites', version: '1.0.0',
    workspace: 'join-workspace', signup: 'create-account', appearance: 'teal' };
const zip = (patch = {}, extra = {}) => Buffer.from(zipSync({
    'or3.manifest.json': strToU8(JSON.stringify({ ...recipe, ...patch })), ...extra,
})).toString('base64');
const hooks = () => createHooks<NitroRuntimeHooks>();
let app = { hooks: hooks() };
const update = (action: string, fields = {}) => applyChange(change.parse({ action, expectedRevision: db.revision, ...fields }), 'admin');
const configure = { accountId: 'a'.repeat(32), token: 'synthetic-key', from: 'team@example.org', appName: 'A & B' };
const name = 'auth.invite:action:created';
const invite = { kind: 'signup' as const, inviteId: 'fixture', email: 'target@example.org', inviteUrl: 'https://chat.example.org/?invite=ABCD2345', expiresAt: Date.now() + 86400000 };
const send = vi.fn(async () => Response.json({ success: true, result: { queued: [invite.email] } }));
beforeEach(async () => {
    app = { hooks: hooks() };
    db.value = ''; db.revision = 0;
    vi.stubGlobal('useNitroApp', () => app);
    vi.stubGlobal('useRuntimeConfig', () => ({ admin: {}, secrets: { provider: 'fixture', namespace: 'or3' }, auth: { invite: { tokenSecret: 'test' } } }));
    vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', 'https://chat.example.org');
    vi.stubGlobal('fetch', send);
    await update('install', { zipBase64: zip() });
    await update('configure', configure);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); vi.restoreAllMocks(); });

it('disables replacements, redacts tokens, preserves revisions and removes the installation', async () => {
    expect(JSON.stringify(await status())).not.toContain(configure.token);
    await update('enable');
    await update('install', { zipBase64: zip() });
    expect((await status()).enabled).toBe(true);
    await expect(update('disable', { expectedRevision: 1 })).rejects.toMatchObject({ statusCode: 409 });
    await update('install', { zipBase64: zip({ appearance: 'slate' }) });
    expect(await status()).toMatchObject({ enabled: false, configured: true });
    await expect(update('configure', { ...configure, accountId: 'b'.repeat(32), token: undefined })).rejects.toMatchObject({ statusCode: 400 });
    await update('configure', { ...configure, token: 'rotated' });
    expect(db.value).not.toContain(configure.token);
    await update('uninstall');
    expect((await status()).version).toBeUndefined();
    await update('install', { zipBase64: zip() });
    expect((await status()).configured).toBe(false);
});

it('refuses executable, malformed and oversized archives without replacing the active state', async () => {
    for (const zipBase64 of [zip({ url: 'https://example.org' }), zip({ kind: 'plugin' }), zip({ signup: 'code' }),
        zip({}, { 'code.js': strToU8('x') }), zip({ version: '0'.repeat(5000) }), 'AAAA']) {
        await expect(update('install', { zipBase64 })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(db.revision).toBe(2);
});

it('sends once per event, updates live, and disposes', async () => {
    register(app as never); register(app as never);
    await app.hooks.callHookParallel(name, invite);
    expect(send).not.toHaveBeenCalled();
    await update('enable');
    await app.hooks.callHookParallel(name, invite);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.stringContaining('/email/sending/send'), expect.objectContaining({
        redirect: 'error', body: expect.stringContaining('ABCD-2345'),
    }));
    await update('disable');
    await app.hooks.callHookParallel(name, invite);
    await update('enable');
    await app.hooks.callHook('close');
    await app.hooks.callHookParallel(name, invite);
    expect(send).toHaveBeenCalledTimes(1);
});
it('blocks safe mode and duplicate standalone registration', async () => {
    Object.assign(app, { [Symbol.for('or3.cloudflare-invites.dispose')]: true });
    expect(blockedReason()).toContain('standalone');
    vi.stubGlobal('useRuntimeConfig', () => ({ admin: { disableNonCorePlugins: true } }));
    expect(blockedReason()).toContain('safe mode');
});
it('limits a workspace burst even with distinct recipients', async () => {
    register(app as never);
    await update('enable');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 31; i++) await app.hooks.callHookParallel(name, { ...invite,
        kind: 'workspace', role: 'viewer', workspaceId: 'burst', email: 'person' + i + '@example.org' });
    expect(send).toHaveBeenCalledTimes(30);
});

it('bounds lookup time and prevents a late vault result from sending', async () => {
    const installation = await import('../installation');
    await update('enable');
    const saved = await installation.currentInstallation();
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(installation, 'currentInstallation').mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(saved), 6000)));
    register(app as never);
    const done = app.hooks.callHookParallel(name, invite);
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).not.toHaveBeenCalled();
});

it('retains a guarded removal path for corrupted configuration', async () => {
    db.value = 'invalid';
    expect(await status()).toMatchObject({ corrupt: true, enabled: false });
    await expect(update('enable')).rejects.toMatchObject({ statusCode: 409 });
    await update('uninstall');
    expect((await status()).corrupt).toBe(false);
});
