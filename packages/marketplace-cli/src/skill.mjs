import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const name = 'or3-marketplace-submit';
const entry = 'SKILL.md';
const marker = '.or3-marketplace.json';
const source = join(import.meta.dirname, '..', 'skills', name, entry);
const digest = (content) => createHash('sha256').update(content).digest('hex');
const metadataFor = (version, sha256) => JSON.stringify({ name, version, sha256 }) + '\n';
const validVersion = (value) => typeof value === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,99}$/.test(value);
const conflict = (path) => Object.assign(
    new Error(`Cannot safely change ${path}. Move the existing skill aside or restore its original files first.`),
    { code: 'skill-conflict' }
);

async function statIfPresent(path) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function inspect(path) {
    const directory = await statIfPresent(path);
    if (!directory) return { status: 'not-installed' };
    if (!directory.isDirectory()) throw conflict(path);
    const files = await readdir(path);
    if (!files.includes(marker)) return { status: 'unmanaged' };
    if (files.length !== 2 || !files.includes(entry)) return { status: 'modified' };
    for (const filename of files) {
        const stat = await lstat(join(path, filename));
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) throw conflict(path);
    }
    const metadata = await readFile(join(path, marker), 'utf8');
    let info;
    try {
        info = JSON.parse(metadata);
    } catch (error) {
        if (error instanceof SyntaxError) return { status: 'modified' };
        throw error;
    }
    if (info?.name !== name || !validVersion(info.version) || metadata !== metadataFor(info.version, info.sha256) ||
        info.sha256 !== digest(await readFile(join(path, entry)))) return { status: 'modified' };
    return { status: 'installed', version: info.version, sha256: info.sha256 };
}

async function replaceFile(path, filename, content) {
    const temp = join(path, '.' + randomUUID());
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    try {
        await rename(temp, join(path, filename));
    } catch (error) {
        await unlink(temp);
        throw error;
    }
}

/** Install only the bundled skill. Never remove an agent's other files or a manually authored skill. */
export async function manageSkill({ action, agent, baseDirectory, version }) {
    if (!['install', 'uninstall', 'status'].includes(action) || !['codex', 'claude'].includes(agent) ||
        !validVersion(version)) {
        throw Object.assign(new Error('Choose skill install, status or uninstall and --agent codex or claude.'),
            { code: 'skill-invalid' });
    }
    const base = resolve(baseDirectory ?? (agent === 'codex'
        ? join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills')
        : join(homedir(), '.claude', 'skills')));
    const path = join(base, name);
    const baseStat = await statIfPresent(base);
    if (baseStat && !baseStat.isDirectory()) throw conflict(base);
    const current = await inspect(path);
    const result = (status, installed = version) => ({ status, agent, version: installed, path });
    if (action === 'status') return result(current.status, current.version);
    if (current.status === 'unmanaged' || current.status === 'modified') throw conflict(path);

    if (action === 'uninstall') {
        if (current.status === 'not-installed') return result('not-installed');
        await unlink(join(path, entry));
        await unlink(join(path, marker));
        await rmdir(path);
        return result('uninstalled', current.version);
    }

    const content = await readFile(source);
    const sha256 = digest(content);
    const metadata = metadataFor(version, sha256);
    if (current.status === 'not-installed') {
        await mkdir(base, { recursive: true, mode: 0o700 });
        await mkdir(path, { mode: 0o700 });
        await writeFile(join(path, entry), content, { flag: 'wx', mode: 0o600 });
        await writeFile(join(path, marker), metadata, { flag: 'wx', mode: 0o600 });
    } else if (current.sha256 !== sha256 || current.version !== version) {
        // A previous, unedited CLI install can be upgraded in place.
        if (current.sha256 !== sha256) await replaceFile(path, entry, content);
        await replaceFile(path, marker, metadata);
    }
    return result('installed');
}
