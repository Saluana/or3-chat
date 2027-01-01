import { chmod, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Installed extensions can be read-only. Never chmod a linked dependency or source tree.
export async function removeFixture(root: string, policy: 'strict' | 'ignore-missing' | 'ignore-stat-errors' = 'strict') {
    async function writable(path: string): Promise<void> {
        const info = await lstat(path).catch(error => {
            if (policy !== 'ignore-stat-errors') throw error;
            return null;
        });
        if (!info?.isDirectory()) return;
        await chmod(path, info.mode | 0o700);
        for (const entry of await readdir(path, { withFileTypes: true })) {
            if (entry.isDirectory()) await writable(join(path, entry.name));
        }
    }
    try { await writable(root); }
    catch (error) {
        if (policy !== 'ignore-missing' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rm(root, { recursive: true, force: true });
}
