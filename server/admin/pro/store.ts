import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { decryptLibrarySecret, encryptLibrarySecret } from '../library/link-crypto';
import { AdvisoryPluginOperationLock } from '../plugins/package-operation-lock';
import { code, label, link, pairingId, role, secret, token } from './contracts';

const record = z
    .object({
        active: z.object({ link, token }).strict().optional(),
        pending: z
            .object({
                id: pairingId,
                secret,
                label,
                role,
                code,
                expiresAt: z.string().datetime(),
                nextPollAt: z.number(),
                delay: z.number(),
            })
            .strict()
            .optional(),
        revokePending: z.boolean().optional(),
    })
    .strict();
export type ProRecord = z.infer<typeof record>;
export interface Snapshot {
    revision: string;
    data: ProRecord;
    unreadable?: boolean;
}
export class ConnectionChanged extends Error {}

export interface ProConfig {
    registryOrigin: string;
    instanceId: string;
    secret: string;
    directory: string;
}

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function createProStore(config: ProConfig) {
    if (!config.secret.trim() || !config.instanceId) throw new Error('Pro host storage is unconfigured');
    const dir = join(config.directory, 'pro');
    const file = join(dir, 'connection.json');
    const lock = new AdvisoryPluginOperationLock(dir, undefined, true);
    // Domain separate both the key and AAD from personal Library credentials.
    const key = digest('or3-pro-host-v1\0' + config.secret);
    const binding = (data: ProRecord) =>
        JSON.stringify([
            'or3-pro-host-v1',
            config.registryOrigin,
            data.active?.link.siteId,
            data.active?.link.role,
            data.pending?.id,
            data.pending?.role,
        ]);
    const context = (aad: string) => ({
        userId: aad,
        instanceId: config.instanceId,
        purpose: 'library-token' as const,
    });
    async function read(): Promise<Snapshot> {
        let raw: string;
        try {
            raw = await readFile(file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                return { revision: digest(''), data: {} };
            throw error;
        }
        const revision = digest(raw);
        try {
            const { aad, ciphertext } = z
                .object({
                    aad: z.string(),
                    ciphertext: z
                        .string()
                        .regex(/^llv1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/),
                })
                .strict()
                .parse(JSON.parse(raw));
            const data = record.parse(JSON.parse(decryptLibrarySecret(ciphertext, key, context(aad))));
            if (aad === binding(data)) return { revision, data };
        } catch {
            /* Recovery requires explicit confirmation before replacement. */
        }
        return { revision, data: {}, unreadable: true };
    }

    async function write(expected: string, data: ProRecord): Promise<Snapshot> {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const lease = await lock.acquire('connection', { timeoutMs: 3000 });
        const temporary = file + '.' + randomUUID() + '.tmp';
        try {
            const prior = await read();
            if (prior.revision !== expected) throw new ConnectionChanged();
            const aad = binding(data);
            const ciphertext = encryptLibrarySecret(
                JSON.stringify(record.parse(data)),
                key,
                context(aad)
            );
            const raw = JSON.stringify({ aad, ciphertext });
            await writeFile(temporary, raw, { mode: 0o600, flag: 'wx', flush: true });
            if (prior.unreadable) {
                const evidence = await readFile(file);
                await writeFile(file + '.unreadable-' + randomUUID(), evidence, {
                    mode: 0o600,
                    flag: 'wx',
                });
            }
            await rename(temporary, file);
            return { revision: digest(raw), data };
        } finally {
            await rm(temporary, { force: true }).catch(() => undefined);
            await lease.release();
        }
    }
    // Serialize only the local commit with credential replacement. Never hold
    // the connection lock during network requests or package verification.
    async function whileCurrent(expectedToken: string, commit: () => Promise<void>) {
        const lease = await lock.acquire('connection', { timeoutMs: 3000 });
        try {
            if ((await read()).data.active?.token !== expectedToken) throw new ConnectionChanged();
            await commit();
        } finally {
            await lease.release();
        }
    }
    return { read, write, whileCurrent };
}
