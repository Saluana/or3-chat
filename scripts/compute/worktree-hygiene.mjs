#!/usr/bin/env node
/**
 * @module scripts/compute/worktree-hygiene
 *
 * Reports on this repository's linked worktrees and, with `--clean`, deletes
 * the rebuildable caches of the finished, idle ones. It never removes a
 * worktree, and never touches local data, tracked files or your own files.
 *
 * node scripts/compute/worktree-hygiene.mjs [--clean] [--sizes] [--min-age-days 3] [--base <ref>] [--repo <path>]
 *
 * `git worktree lock <path>` protects a worktree from `--clean`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE_DIRECTORIES = [
    'node_modules', '.nuxt', '.output', 'test-results', 'playwright-report', 'coverage',
    '.or3-plugin-dev', '.nuxt-plugin-dev',
];
const LOCAL_STATE = ['.data', '.or3'];
const DATABASE = /\.(?:sqlite3?|db)$/i;
const DAY = 24 * 60 * 60_000;
const USAGE = 'Usage: node scripts/compute/worktree-hygiene.mjs [--clean] [--sizes] [--min-age-days 3] [--base <ref>] [--repo <path>]';

function git(cwd, ...args) {
    // A hook's GIT_DIR would silently point every command at another checkout.
    const env = { ...process.env };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[name];
    // Without optional locks, reading status cannot rewrite an index and make
    // an idle worktree look active.
    return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
        encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    });
}

function gitSucceeds(cwd, ...args) {
    try { git(cwd, ...args); return true; }
    catch { return false; }
}

function parseWorktreeList(text) {
    return text.split('\n\n').filter(block => block.trim()).map(block => {
        const entry = { path: '', head: '', branch: '', bare: false, locked: false, prunable: false };
        for (const line of block.split('\n')) {
            const space = line.indexOf(' ');
            const key = space < 0 ? line : line.slice(0, space);
            const value = space < 0 ? '' : line.slice(space + 1);
            if (key === 'worktree') entry.path = value;
            else if (key === 'HEAD') entry.head = value;
            else if (key === 'branch') entry.branch = value.replace('refs/heads/', '');
            else if (key === 'bare' || key === 'locked' || key === 'prunable') entry[key] = true;
        }
        return entry;
    });
}

function resolveBase(repo, requested, main) {
    const commit = ref => git(repo, 'rev-parse', '--verify', `${ref}^{commit}`).trim();
    if (requested) return { name: requested, commit: commit(requested) };
    try {
        const ref = git(repo, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD').trim();
        return { name: ref.replace('refs/remotes/', ''), commit: commit(ref) };
    } catch {
        return { name: main.branch || main.head.slice(0, 9), commit: main.head };
    }
}

/** Local data hiding inside a cache directory, which makes it not rebuildable. */
function localDataIn(directory, databases) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (LOCAL_STATE.includes(entry.name) || (databases && entry.isFile() && DATABASE.test(entry.name))) return path;
        if (entry.isDirectory() && entry.name !== 'node_modules') {
            const found = localDataIn(path, databases);
            if (found) return found;
        }
    }
    return null;
}

/** What checkouts borrow through links, whole caches or single packages. */
function linkedTargets(checkouts) {
    const links = [];
    const follow = (owner, path) => {
        try { links.push({ owner, target: realpathSync(path) }); }
        catch { /* A dangling link borrows nothing. */ }
    };
    const entries = directory => {
        try { return lstatSync(directory).isDirectory() ? readdirSync(directory, { withFileTypes: true }) : []; }
        catch { return []; }
    };
    for (const checkout of checkouts) {
        for (const entry of entries(checkout)) {
            if (entry.isSymbolicLink() && CACHE_DIRECTORIES.includes(entry.name)) follow(checkout, join(checkout, entry.name));
        }
        const modules = join(checkout, 'node_modules');
        for (const entry of entries(modules)) {
            const path = join(modules, entry.name);
            if (entry.isSymbolicLink()) follow(checkout, path);
            else if (entry.isDirectory() && entry.name.startsWith('@')) {
                for (const scoped of entries(path)) if (scoped.isSymbolicLink()) follow(checkout, join(path, scoped.name));
            }
        }
    }
    return links;
}

/** Cache directories present in a worktree; `keep` says why one must stay. */
function cachesIn(worktree, otherWorktrees, links) {
    const caches = [];
    for (const name of CACHE_DIRECTORIES) {
        const path = join(worktree, name);
        let stat;
        try { stat = lstatSync(path); }
        catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }
        let keep = '';
        if (!stat.isDirectory()) keep = 'not a directory of its own';
        else if (git(worktree, 'ls-files', '--', name)) keep = 'holds tracked files';
        else if (otherWorktrees.some(other => other.startsWith(path + sep))) keep = 'holds another worktree';
        else if (links.some(({ owner, target }) => owner !== worktree && (target === path || target.startsWith(path + sep)))) {
            keep = 'another checkout links into it';
        }
        else if (name !== 'node_modules') {
            // A plugin development instance keeps its accounts in databases.
            const data = localDataIn(path, name === '.or3-plugin-dev');
            if (data) keep = `holds local data (${relative(worktree, data)})`;
        }
        caches.push({ name, path, keep });
    }
    return caches;
}

/**
 * Newest change to the worktree: its files and local data, the cache
 * directories themselves (a recent build or dev server) and git's own state.
 */
function latestActivity(worktree) {
    let latest = 0;
    const visit = path => { latest = Math.max(latest, lstatSync(path).mtimeMs); };
    const walk = directory => {
        visit(directory);
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.name === '.git') continue;
            const path = join(directory, entry.name);
            if (entry.isDirectory() && !CACHE_DIRECTORIES.includes(entry.name)) walk(path);
            else visit(path);
        }
    };
    walk(worktree);
    const gitDirectory = git(worktree, 'rev-parse', '--absolute-git-dir').trim();
    // Not the reflog: routine `git gc` rewrites it in every worktree at once.
    for (const name of ['HEAD', 'index']) {
        if (existsSync(join(gitDirectory, name))) visit(join(gitDirectory, name));
    }
    return latest;
}

function realOrSame(path) {
    try { return realpathSync(path); }
    catch { return resolve(path); }
}

/**
 * Classifies every linked worktree without changing anything.
 *
 * @param {{ repo?: string, baseRef?: string, minAgeDays?: number, now?: number }} [options]
 */
export function inspectWorktrees({ repo = process.cwd(), baseRef, minAgeDays = 3, now = Date.now() } = {}) {
    const [main, ...linked] = parseWorktreeList(git(repo, 'worktree', 'list', '--porcelain'));
    const base = resolveBase(repo, baseRef, main);
    const paths = linked.map(entry => realOrSame(entry.path));
    const callers = [process.cwd(), repo].map(realOrSame);
    const links = linkedTargets([realOrSame(main.path), ...paths]);
    const existing = [];
    const missing = [];
    for (const [index, entry] of linked.entries()) {
        if (entry.bare) continue;
        if (entry.prunable || (!entry.locked && !existsSync(entry.path))) {
            // Pruning forgets a detached HEAD: its commits then await garbage collection.
            let unreferenced = false;
            if (!entry.branch) {
                try { unreferenced = !git(repo, 'for-each-ref', '--count=1', '--contains', entry.head).trim(); }
                catch { unreferenced = true; }
            }
            missing.push({ path: entry.path, head: entry.head, branch: entry.branch, unreferenced });
            continue;
        }
        const path = paths[index];
        const worktree = {
            path: entry.path, head: entry.head, branch: entry.branch,
            dirty: false, merged: false, idleDays: 0, localData: [], caches: [], reasons: [],
        };
        existing.push(worktree);
        if (entry.locked) worktree.reasons.push('locked');
        if (callers.some(caller => caller === path || caller.startsWith(path + sep))) worktree.reasons.push('you are in it');
        try {
            worktree.localData = LOCAL_STATE.filter(name => existsSync(join(path, name)));
            worktree.dirty = git(path, 'status', '--porcelain', '--untracked-files=normal') !== '';
            worktree.merged = gitSucceeds(path, 'merge-base', '--is-ancestor', 'HEAD', base.commit);
            worktree.idleDays = Math.max(0, now - latestActivity(path)) / DAY;
            worktree.caches = cachesIn(path, paths, links);
        } catch (error) {
            worktree.reasons.push(`unreadable (${String(error.message).split('\n')[0]})`);
            continue;
        }
        if (worktree.dirty) worktree.reasons.push('uncommitted or untracked files');
        if (!worktree.merged) worktree.reasons.push(`not merged into ${base.name}`);
        if (worktree.idleDays <= minAgeDays) worktree.reasons.push('recently used');
    }
    return { main: main.path, base: base.name, minAgeDays, existing, missing };
}

const removable = worktree => (worktree.reasons.length ? [] : worktree.caches.filter(cache => !cache.keep));

function diskUsage(path) {
    try { return Number(execFileSync('du', ['-sk', path], { encoding: 'utf8' }).split('\t')[0]) * 1024; }
    catch { return 0; }
}

/**
 * Reports by default. `clean: true` deletes the listed caches, then prunes
 * missing worktree entries unless that would orphan a commit.
 *
 * @param {Parameters<typeof inspectWorktrees>[0] & { clean?: boolean, sizes?: boolean }} [options]
 */
export function runHygiene({ clean = false, sizes = false, ...options } = {}) {
    const report = inspectWorktrees(options);
    // Measured before anything is deleted.
    if (sizes) for (const cache of report.existing.flatMap(removable)) cache.bytes = diskUsage(cache.path);
    const removed = [];
    const failed = [];
    let pruned = false;
    if (clean) {
        for (const cache of report.existing.flatMap(removable)) {
            try {
                rmSync(cache.path, { recursive: true, force: true });
                removed.push(cache.path);
            } catch (error) { failed.push(`${cache.path}: ${error.message}`); }
        }
        if (report.missing.length && !report.missing.some(entry => entry.unreferenced)) {
            git(options.repo ?? process.cwd(), 'worktree', 'prune');
            pruned = true;
        }
    }
    return { ...report, clean, removed, failed, pruned };
}

function formatReport(report) {
    const name = entry => `${entry.path} (${entry.branch || `detached ${entry.head.slice(0, 9)}`})`;
    const details = worktree => [
        `idle ${worktree.idleDays.toFixed(1)}d`,
        ...(worktree.localData.length ? [`local data kept: ${worktree.localData.join(', ')}`] : []),
        ...worktree.caches.filter(cache => cache.keep).map(cache => `keeps ${cache.name}: ${cache.keep}`),
    ].join('; ');
    const lines = [`Linked worktrees of ${report.main}`,
        `Caches are removable when clean, merged into ${report.base} and idle more than ${report.minAgeDays} days.`];

    const cleanable = report.existing.filter(worktree => removable(worktree).length);
    const gib = bytes => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
    lines.push('', `${report.clean ? 'Cleaned' : 'Would clean'} (${cleanable.length}):`);
    for (const worktree of cleanable) {
        const caches = removable(worktree).map(cache => cache.bytes === undefined ? cache.name : `${cache.name} ${gib(cache.bytes)}`);
        lines.push(`  ${name(worktree)}`, `    ${caches.join(', ')}; ${details(worktree)}`);
    }
    const measured = cleanable.flatMap(removable).filter(cache => cache.bytes !== undefined);
    if (measured.length) lines.push(`  Total: up to ${gib(measured.reduce((sum, cache) => sum + cache.bytes, 0))} (shared files are counted each time).`);

    const kept = report.existing.filter(worktree => !removable(worktree).length);
    lines.push('', `Left alone (${kept.length}):`);
    for (const worktree of kept) {
        lines.push(`  ${name(worktree)}`, `    ${worktree.reasons.join(', ') || 'no removable caches'}; ${details(worktree)}`);
    }

    lines.push('', `Missing folders (${report.missing.length}):`);
    for (const entry of report.missing) {
        lines.push(`  ${name(entry)}`);
        if (entry.unreferenced) lines.push(`    No branch or tag holds this commit. Keep it with: git tag keep/${entry.head.slice(0, 9)} ${entry.head}`);
    }

    lines.push('');
    if (!report.clean) lines.push('Report only: nothing was changed. --clean deletes the caches under "Would clean".');
    else {
        lines.push(`Removed ${report.removed.length} cache directories.`);
        if (report.pruned) lines.push(`Pruned ${report.missing.length} missing worktree entries.`);
    }
    if (report.missing.some(entry => entry.unreferenced)) {
        lines.push('Missing entries are not pruned until every commit above is held by a branch or tag.');
    }
    for (const failure of report.failed) lines.push(`Could not remove ${failure}`);
    return lines.join('\n');
}

function parseArguments(argv) {
    const options = { clean: false, sizes: false };
    const values = { '--min-age-days': 'minAgeDays', '--base': 'baseRef', '--repo': 'repo' };
    for (let index = 0; index < argv.length; index += 1) {
        const flag = argv[index];
        if (flag === '--clean') options.clean = true;
        else if (flag === '--sizes') options.sizes = true;
        else if (values[flag] && argv[index + 1] && !argv[index + 1].startsWith('--')) options[values[flag]] = argv[++index];
        else throw new Error(USAGE);
    }
    if (options.minAgeDays !== undefined) {
        options.minAgeDays = Number(options.minAgeDays);
        if (!Number.isFinite(options.minAgeDays) || options.minAgeDays < 0) throw new Error(USAGE);
    }
    return options;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const report = runHygiene(parseArguments(process.argv.slice(2)));
        console.log(formatReport(report));
        if (report.failed.length) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
