/** The few file operations installers need. */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Write through a temporary file, so a crash leaves the old content or the new, never half. */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
        const fd = fs.openSync(temporary, 'wx', mode);
        try {
            fs.writeFileSync(fd, data);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temporary, file);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}

export const writeState = (file: string, state: object): void => writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`);

export const removeTree = (target: string): void => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });

/** Total size of the files under `directory`. Files that vanish while counting are skipped. */
export async function directorySize(directory: string): Promise<number> {
    let total = 0;
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const entry of entries) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) total += await directorySize(file);
        else total += await fs.promises.lstat(file).then((stat) => stat.size, () => 0);
    }
    return total;
}
