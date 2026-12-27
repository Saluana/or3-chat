/**
 * Server only. The relay a super admin set up for linked devices, stored beside the Agents switch.
 *
 * `active` is used by everyone. `draft` is one being set up: only the relay's own questions and the
 * admin's check use it, so changing the address leaves the working relay alone until the new one passes.
 * The secret itself is never kept, because OR3 only ever has to compare it.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { relayAddress } from '../../../packages/agent-link/src/providers/iroh/route';

/** What an admin types: `relay.example.com`, or the whole address. Undefined when it can't be a relay's. */
export function readRelayAddress(text: string): string | undefined {
    const typed = text.trim();
    if (!typed || typed.length > 200 || /[\s\\]/.test(typed)) return undefined;
    try {
        const address = relayAddress(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
        const url = new URL(address);
        // The content policy names whole addresses, so a path would promise something it can't keep.
        return url.pathname === '/' && (url.hostname.includes('.') || url.hostname === 'localhost') ? address : undefined;
    } catch {
        return undefined;
    }
}
export const relayFingerprint = (secret: string) => createHash('sha256').update(secret).digest('hex');

const relaySchema = z.object({
    /** `or3` is kept for renting OR3's relay later. */
    kind: z.literal('own'),
    url: z.string().refine(url => readRelayAddress(url) === url),
    contact: z.string().max(254),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type SavedRelay = z.infer<typeof relaySchema>;
const recordSchema = z.object({ version: z.literal(1), active: relaySchema.optional(), draft: relaySchema.optional() }).strict();
export type RelayRecord = Omit<z.infer<typeof recordSchema>, 'version'>;

const writeTails = new Map<string, Promise<unknown>>();

export function createRelaySettingStore(directory: string) {
    const path = join(directory, 'agents-relay.json');

    async function read(): Promise<RelayRecord> {
        let content: string;
        try {
            content = await readFile(path, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
            throw error;
        }
        try {
            // Anything unexpected means no relay.
            const { active, draft } = recordSchema.parse(JSON.parse(content));
            return { active, draft };
        } catch {
            return {};
        }
    }
    function change<T>(make: (record: RelayRecord) => { record: RelayRecord; result: T }): Promise<T> {
        const run = (writeTails.get(path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
            const { record, result } = make(await read());
            await mkdir(dirname(path), { recursive: true });
            const temporary = `${path}.${randomUUID()}.tmp`;
            try {
                await writeFile(temporary, JSON.stringify({ version: 1, ...record }), { mode: 0o600 });
                await rename(temporary, path);
            } finally {
                await rm(temporary, { force: true });
            }
            return result;
        });
        writeTails.set(path, run);
        return run;
    }

    return {
        read,
        /** The secret is in this answer and nowhere else. */
        prepare: (url: string, contact: string) => change((record) => {
            const secret = randomBytes(32).toString('hex');
            const draft: SavedRelay = { kind: 'own', url, contact, fingerprint: relayFingerprint(secret) };
            return { record: { ...record, draft }, result: { draft, secret } };
        }),
        /** The check passed for exactly this one, and `still` counts. False when it was replaced or turned off meanwhile. */
        turnOn: (fingerprint: string, still = () => true) => change((record) => {
            const found = record.draft?.fingerprint === fingerprint && still() ? record.draft : undefined;
            return { record: found ? { active: found } : record, result: found !== undefined };
        }),
        /** It stays set up, so turning it on again needs only the check. */
        turnOff: () => change(({ active, draft }) => ({ record: { draft: active ?? draft }, result: undefined })),
        /** Gives up a change that was never finished. */
        dropDraft: () => change(({ active }) => ({ record: { active }, result: undefined })),
    };
}
