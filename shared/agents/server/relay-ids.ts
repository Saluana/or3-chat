/**
 * Server only. Which iroh IDs our own relay should let in, so strangers can't use it for free.
 *
 * This limits who spends our bandwidth. It protects nothing else: the relay only ever carries sealed
 * traffic, and the computer running the agents checks every device itself.
 *
 * A signed-in person registers an ID for a limited time. The computer's ID never changes and the
 * computer may have no signed-in session, so it lasts long and each linked device, which is signed in,
 * renews it. Only hashes are kept, beside the instance Agents switch, so a restart forgets nothing.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';

const DAY_MS = 24 * 60 * 60_000;
export const RELAY_ID_MS = { host: 30 * DAY_MS, device: DAY_MS } as const;
export const MAX_RELAY_IDS = { host: 4, device: 32 } as const;
const MAX_ENTRIES = 10_000;

export const relayIdSchema = z.object({
    id: z.string().regex(/^[0-9a-f]{64}$/),
    kind: z.enum(['host', 'device']),
}).strict();

const entrySchema = z.object({
    id: z.string(),
    account: z.string(),
    kind: z.enum(['host', 'device']),
    generation: z.number(),
    expiresAt: z.number(),
});
type Entry = z.infer<typeof entrySchema>;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const writeTails = new Map<string, Promise<unknown>>();

export function createRelayIdStore(directory: string, maxEntries = MAX_ENTRIES) {
    const path = join(directory, 'agents-relay-ids.json');

    async function read(): Promise<Entry[]> {
        let content: string;
        try {
            content = await readFile(path, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        try {
            // Anything unexpected admits nobody.
            return z.object({ entries: z.array(entrySchema) }).parse(JSON.parse(content)).entries;
        } catch {
            return [];
        }
    }

    async function write(entries: Entry[]) {
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
            await rename(temporary, path);
        } finally {
            await rm(temporary, { force: true });
        }
    }

    /** Adds or renews. Returns null when the whole list is full. */
    function register(
        account: string,
        { id, kind }: z.infer<typeof relayIdSchema>,
        generation: number,
        now: number,
    ): Promise<{ expiresAt: number } | null> {
        const run = (writeTails.get(path) ?? Promise.resolve())
            .catch(() => undefined)
            .then(async () => {
                const owner = hash(account);
                const idHash = hash(id);
                let entries = (await read()).filter(entry => entry.generation === generation && entry.expiresAt > now &&
                    !(entry.account === owner && entry.id === idHash));
                // Over an account's own limit, its oldest one makes room. Nobody else's is touched.
                const mine = entries.filter(entry => entry.account === owner && entry.kind === kind)
                    .sort((left, right) => left.expiresAt - right.expiresAt);
                const drop = new Set(mine.slice(0, Math.max(0, mine.length - MAX_RELAY_IDS[kind] + 1)));
                entries = entries.filter(entry => !drop.has(entry));
                if (entries.length >= maxEntries) return null;
                const expiresAt = now + RELAY_ID_MS[kind];
                await write([...entries, { id: idHash, account: owner, kind, generation, expiresAt }]);
                return { expiresAt };
            });
        writeTails.set(path, run);
        return run;
    }

    async function admits(id: string, generation: number, now: number): Promise<boolean> {
        const idHash = hash(id);
        return (await read()).some(entry =>
            entry.id === idHash && entry.generation === generation && entry.expiresAt > now);
    }

    return { register, admits };
}
