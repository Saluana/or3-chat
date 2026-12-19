import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createError } from 'h3';
import { z } from 'zod';
import { readPackageZip } from '../../shared/plugins/package-archive';
import { isNonCorePluginDiscoveryDisabled } from '../../shared/plugins/safe-mode';
import { inviteOrigin } from '../auth/invite-created';
import { getActiveSecretStore } from '../secrets/registry';

const manifest = z.object({
    kind: z.literal('invite_email'), schema: z.literal(1), id: z.literal('or3.cloudflare-invites'),
    version: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/), workspace: z.literal('join-workspace'),
    signup: z.literal('create-account'), appearance: z.enum(['teal', 'slate']),
}).strict();
const settings = z.object({
    accountId: z.string().regex(/^[a-fA-F0-9]{32}$/),
    from: z.string().email().max(254), appName: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1F\x7F]+$/),
    token: z.string().regex(/^[!-~]{1,512}$/),
}).strict();
export type Settings = z.infer<typeof settings>;
const record = z.object({ manifest, digest: z.string().max(128), enabled: z.boolean(), settings: settings.optional() }).strict();
type Installation = z.infer<typeof record>;
const revision = { expectedRevision: z.number().int().nonnegative().safe() };
export const change = z.discriminatedUnion('action', [
    z.object({ ...revision, action: z.literal('install'), zipBase64: z.string().min(4).max(10924).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict(),
    settings.partial({ token: true }).extend({ ...revision, action: z.literal('configure') }).strict(),
    ...(['enable','disable','uninstall'] as const).map(action => z.object({ ...revision, action: z.literal(action) }).strict()),
]);
function inviteSigningConfigured(config: { auth?: { invite?: { tokenSecret?: string } } }) {
    return Boolean(config.auth?.invite?.tokenSecret?.trim());
}

export function blockedReason() {
    const config = useRuntimeConfig();
    if (isNonCorePluginDiscoveryDisabled(config.admin)) return 'Plugin safe mode is active.';
    if (Symbol.for('or3.cloudflare-invites.dispose') in useNitroApp()) return 'Remove the standalone invite sender and rebuild first.';
    if (!inviteSigningConfigured(config)) return 'Configure invite signing first.';
    if (!inviteOrigin()?.startsWith('https://')) return 'Configure the public HTTPS invite origin first.';
    return null;
}
async function readUpload(base64: string) {
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > 8192 || bytes.toString('base64') !== base64) throw invalid();
    const dir = await mkdtemp(join(tmpdir(), 'or3-invite-'));
    try {
        const result = await readPackageZip(bytes, { extractDirectory: dir, limits: {
            maximumEntries: 1, maximumFileBytes: 4096, maximumPackageBytes: 4096, maximumPathBytes: 32,
        } });
        if (result.entries !== 1 || result.files[0]?.path !== 'or3.manifest.json') throw invalid();
        const raw = await readFile(join(dir, 'or3.manifest.json'));
        return { digest: result.digest, manifest: manifest.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))) };
    } catch { throw invalid(); }
    finally { await rm(dir, { force: true, recursive: true }); }
}
const invalid = () => createError({ statusCode: 400, statusMessage: 'Invalid invite email package or settings.' });
const conflict = () => createError({ statusCode: 409, statusMessage: 'Review the current installation and try again.' });
const unavailable = () => createError({ statusCode: 503, statusMessage: 'Invite email storage unavailable.' });
function vaultCode(error: unknown) {
    return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}
function vaultError(error: unknown): never {
    if (vaultCode(error) === 'revision_conflict') throw conflict();
    throw unavailable();
}
function inviteStorage(): { provider?: string; namespace?: string } | undefined {
    return useRuntimeConfig().secrets;
}
export function hasInviteStorage() {
    const config = inviteStorage();
    return Boolean(config?.provider && config.namespace?.trim());
}

function vault() {
    if (!hasInviteStorage()) throw unavailable();
    const store = getActiveSecretStore();
    const namespace = inviteStorage()?.namespace;
    if (!store || !namespace) throw unavailable();
    const scope = { namespace, ownerUserId: '@deployment', workspaceId: '@deployment', consumerId: '@or3.invite-email' };
    return { store, scope, name: 'installation' };
}
class InvalidInstallation extends Error {}

export async function currentInstallation() {
    const { store, scope, name } = vault();
    const result = await store.resolve({ scope, selector: { name } }).catch((error: unknown) => {
        if (vaultCode(error) === 'not_found') return null;
        return vaultError(error);
    });
    if (!result) return null;
    try { return { item: record.parse(JSON.parse(result.value)), revision: result.meta.ref.revision }; }
    catch { throw new InvalidInstallation(); }
}

function inspectInstallation() {
    const { store, scope, name } = vault();
    return store.inspect({ scope, name }).catch(vaultError);
}

export async function status() {
    const storageConfigured = hasInviteStorage();
    const meta = storageConfigured ? await inspectInstallation() : null;
    let corrupt = false;
    let current = null;
    if (meta?.state === 'available') {
        try {
            current = await currentInstallation();
            if (!current) throw conflict();
        } catch (error) {
            if (!(error instanceof InvalidInstallation)) throw error;
            corrupt = true;
        }
    }
    const item = current?.item;
    return {
        storageConfigured,
        revision: current?.revision ?? meta?.ref.revision ?? 0,
        version: item?.manifest.version, appearance: item?.manifest.appearance, digest: item?.digest,
        enabled: item?.enabled ?? false, corrupt,
        blocked: corrupt ? 'Stored settings are invalid. Uninstall before reinstalling.' : blockedReason(),
        configured: !!item?.settings, from: item?.settings?.from, appName: item?.settings?.appName,
        accountId: item?.settings?.accountId,
    };
}

export async function applyChange(input: z.infer<typeof change>, actorId: string) {
    const { store, scope, name } = vault();
    const { expectedRevision, action } = input;
    const key = { scope, name, expectedRevision };
    if (action === 'uninstall') {
        if (!expectedRevision) throw conflict();
        return (await store.delete(key, { actorId }).catch(vaultError)).ref.revision;
    }
    const current = await currentInstallation().catch((error: unknown) => {
        if (error instanceof InvalidInstallation) throw conflict();
        throw error;
    });
    if (current && current.revision !== expectedRevision) throw conflict();
    let next: Installation;
    if (input.action === 'install') {
        const pkg = await readUpload(input.zipBase64);
        if (current?.item.digest === pkg.digest) return current.revision;
        next = { ...pkg, settings: current?.item.settings, enabled: false };
    } else {
        if (!current) throw conflict();
        next = { ...current.item, enabled: false };
        if (input.action === 'configure') {
            const { accountId, appName, from } = input;
            const token = input.token ?? (accountId === next.settings?.accountId ? next.settings.token : undefined);
            if (!token) throw invalid();
            next.settings = { accountId, appName, from, token };
        } else if (action === 'enable') {
            const reason = blockedReason() ?? (!next.settings ? 'Save sender settings before enabling email.' : null);
            if (reason) throw createError({ statusCode: 422, statusMessage: reason });
            next.enabled = true;
        }
    }
    return (await store.put({ ...key, value: JSON.stringify(next) }, { actorId }).catch(vaultError)).ref.revision;
}
