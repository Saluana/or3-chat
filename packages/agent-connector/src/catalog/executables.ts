/** Read-only filesystem access and safe executable lookup. Nothing here writes. */

import fs from 'node:fs';
import path from 'node:path';

export interface FsProbe {
    isDirectory(target: string): boolean;
    isFile(target: string): boolean;
    isExecutable(target: string): boolean;
    listDirectory(target: string): string[];
    readTextFile(target: string, options?: { canonical: true; maxBytes: number }): string | undefined;
    realPath(target: string): string | undefined;
}

const attempt = <T>(read: () => T, fallback: T): T => {
    try {
        return read();
    } catch {
        return fallback;
    }
};

/** Read a previously resolved file. Never block on a FIFO or follow a swapped symlink. */
function readRegularFile(file: string, maxBytes: number): string | undefined {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.size > maxBytes) return undefined;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
        const opened = fs.fstatSync(fd);
        if (
            !opened.isFile() ||
            opened.dev !== before.dev ||
            opened.ino !== before.ino ||
            opened.size > maxBytes ||
            fs.realpathSync.native(file) !== file
        ) {
            return undefined;
        }
        // Read at most the checked size, even if the file grows while it is open.
        const buffer = Buffer.alloc(opened.size);
        let offset = 0;
        while (offset < buffer.length) {
            const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
            if (!count) return undefined;
            offset += count;
        }
        return buffer.toString('utf8');
    } finally {
        fs.closeSync(fd);
    }
}

export const nodeFsProbe: FsProbe = {
    isDirectory: (target) => attempt(() => fs.statSync(target).isDirectory(), false),
    isFile: (target) => attempt(() => fs.statSync(target).isFile(), false),
    isExecutable: (target) =>
        attempt(() => {
            fs.accessSync(target, fs.constants.X_OK);
            return fs.statSync(target).isFile();
        }, false),
    listDirectory: (target) => attempt(() => fs.readdirSync(target), []),
    readTextFile: (target, options) =>
        attempt(() => {
            const file = options?.canonical ? target : fs.realpathSync.native(target);
            return readRegularFile(file, options?.maxBytes ?? 4 * 1024 * 1024);
        }, undefined),
    realPath: (target) => attempt(() => fs.realpathSync.native(target), undefined),
};

/**
 * Keep absolute entries only. Relative entries and `node_modules/.bin` (added by
 * `npx`/package scripts) would let the current project supply an "agent".
 */
export function safePathEntries(pathValue: string): string[] {
    const projectBin = `${path.sep}node_modules${path.sep}.bin`;
    return pathValue
        .split(path.delimiter)
        .filter((entry) => path.isAbsolute(entry) && !path.normalize(entry).replace(/[/\\]+$/, '').endsWith(projectBin));
}

export function findExecutable(name: string, pathValue: string, probe: FsProbe = nodeFsProbe): string | undefined {
    for (const directory of safePathEntries(pathValue)) {
        const candidate = path.join(directory, name);
        if (probe.isExecutable(candidate)) return candidate;
    }
    return undefined;
}
