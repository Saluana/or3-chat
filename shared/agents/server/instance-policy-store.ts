/**
 * Server only. The instance "Agents" switch, stored beside other admin data.
 * It holds a boolean and a generation; never agent data or credentials.
 */
import { env } from 'node:process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface InstanceAgentsPolicyRecord {
    experimentalAgentsEnabled: boolean;
    /** Increases on every disable so earlier sessions can tell they are stale. */
    policyGeneration: number;
}

const DEFAULT: InstanceAgentsPolicyRecord = {
    experimentalAgentsEnabled: false,
    policyGeneration: 0,
};

const writeTails = new Map<string, Promise<unknown>>();

export function createInstanceAgentsPolicyStore(directory: string) {
    const path = join(directory, 'agents-policy.json');

    async function read(): Promise<InstanceAgentsPolicyRecord> {
        let content: string;
        try {
            content = await readFile(path, 'utf8');
        } catch (error) {
            // The app starts a private loopback server. An existing administrator decision always wins.
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return { ...DEFAULT, experimentalAgentsEnabled: env.OR3_MAC_MANAGED_LOCAL === 'true' };
            }
            throw error;
        }
        try {
            const value = JSON.parse(content) as Partial<InstanceAgentsPolicyRecord>;
            const generation = value.policyGeneration;
            return {
                // Anything unexpected reads as off.
                experimentalAgentsEnabled: value.experimentalAgentsEnabled === true,
                policyGeneration: Number.isSafeInteger(generation) && generation! >= 0 ? generation! : 0,
            };
        } catch {
            return { ...DEFAULT };
        }
    }

    async function write(record: InstanceAgentsPolicyRecord) {
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, JSON.stringify({ version: 1, ...record }), { mode: 0o600 });
            await rename(temporary, path);
        } finally {
            await rm(temporary, { force: true });
        }
    }

    function setEnabled(enabled: boolean): Promise<InstanceAgentsPolicyRecord> {
        const run = (writeTails.get(path) ?? Promise.resolve())
            .catch(() => undefined)
            .then(async () => {
                const current = await read();
                const next = {
                    experimentalAgentsEnabled: enabled,
                    // Every disable bumps, even a repeated one.
                    policyGeneration: current.policyGeneration + (enabled ? 0 : 1),
                };
                await write(next);
                return next;
            });
        writeTails.set(path, run);
        return run;
    }

    return { read, setEnabled };
}
