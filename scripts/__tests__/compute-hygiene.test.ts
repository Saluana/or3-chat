import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lutimesSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pruneLocalUiImages, selectStaleUiImageTags } from '../cli/deploy-ui.mjs';
import { acquireHeavyLock, assertFreeDisk } from '../compute/heavy-lock.mjs';
import { runHygiene } from '../compute/worktree-hygiene.mjs';

const heavyLock = resolve('scripts/compute/heavy-lock.mjs');
const hygiene = resolve('scripts/compute/worktree-hygiene.mjs');
const directories: string[] = [];
const children: ChildProcess[] = [];

async function temporary(): Promise<string> {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'or3-compute-')));
    directories.push(directory);
    return directory;
}

async function file(path: string, contents = 'x'): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
}

afterEach(async () => {
    vi.unstubAllEnvs();
    for (const child of children.splice(0)) child.kill('SIGKILL');
    await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('heavy-job lock', () => {
    const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
    const owner = (lockDir: string) => JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'));
    const abandon = (lockDir: string, fields: object) => file(join(lockDir, 'owner.json'), JSON.stringify(fields));

    it('gives one owner the lock, then the next once it is released', async () => {
        const lockDir = join(await temporary(), 'lock');
        const first = await acquireHeavyLock({ lockDir, command: 'first build', cwd: '/first' });
        expect(owner(lockDir)).toMatchObject({ pid: process.pid, command: 'first build', cwd: '/first' });
        expect(Date.parse(owner(lockDir).startedAt)).not.toBeNaN();
        await expect(acquireHeavyLock({ lockDir, waitMs: 40, pollMs: 10 })).rejects.toThrow('first build');
        expect(owner(lockDir).command).toBe('first build');

        const onWait = vi.fn();
        const second = acquireHeavyLock({ lockDir, command: 'second', waitMs: 5_000, pollMs: 10, onWait });
        await expect.poll(() => onWait.mock.calls.length).toBe(1);
        first.release();
        (await second).release();
        expect(existsSync(lockDir)).toBe(false);
    });

    it('takes over from a dead or expired owner, who can no longer release it', async () => {
        const lockDir = join(await temporary(), 'lock');
        await abandon(lockDir, { pid: deadPid(), command: 'killed', startedAt: new Date().toISOString() });
        const recovered = await acquireHeavyLock({ lockDir, command: 'recovered', waitMs: 0 });
        expect(owner(lockDir).command).toBe('recovered');
        // Alive, but older than the limit.
        const successor = await acquireHeavyLock({ lockDir, command: 'successor', waitMs: 500, staleMs: 20, pollMs: 30 });
        recovered.release();
        expect(owner(lockDir).command).toBe('successor');
        successor.release();
        expect(readdirSync(dirname(lockDir))).toEqual([]);
    });

    it('leaves a lock that is still being written, but reclaims an abandoned one', async () => {
        const lockDir = join(await temporary(), 'lock');
        await mkdir(lockDir);
        await expect(acquireHeavyLock({ lockDir, waitMs: 0 })).rejects.toThrow('Another heavy job');
        const minuteAgo = new Date(Date.now() - 60_000);
        await utimes(lockDir, minuteAgo, minuteAgo);
        (await acquireHeavyLock({ lockDir, waitMs: 500, pollMs: 10 })).release();
    });

    it('refuses heavy work when the disk is nearly full', () => {
        const statfs = () => ({ bavail: (5 * 1024 ** 3) / 4096, bsize: 4096 });
        expect(() => assertFreeDisk({ statfs })).toThrow(/5\.0 GiB free.*10 GiB required.*worktree-hygiene\.mjs/);
        expect(assertFreeDisk({ statfs, minGb: 4 })).toBe(5);
        vi.stubEnv('OR3_MIN_FREE_DISK_GB', '2');
        expect(assertFreeDisk({ statfs })).toBe(5);
        vi.stubEnv('OR3_MIN_FREE_DISK_GB', 'plenty');
        expect(() => assertFreeDisk({ statfs })).toThrow('OR3_MIN_FREE_DISK_GB');
    });

    it('serializes commands, passes their exit code through and releases on a signal', async () => {
        const directory = await temporary();
        // Its own temporary directory keeps this run clear of the machine's real lock.
        const env = { ...process.env, TMPDIR: directory };
        const lockDir = join(directory, 'or3-heavy-job.lock');
        const run = (flags: string[], script: string) => spawnSync(process.execPath,
            [heavyLock, ...flags, '--', process.execPath, '-e', script], { cwd: directory, env, encoding: 'utf8' });
        const marker = (name: string) => `require('node:fs').writeFileSync('${name}', String(process.pid))`;

        expect(run(['--min-disk-gb', '0'], 'process.exit(7)').status).toBe(7);
        expect(existsSync(lockDir)).toBe(false);
        const full = run(['--min-disk-gb', '1000000000'], marker('too-full'));
        expect(full.status).toBe(1);
        expect(full.stderr).toContain('Not enough free disk');

        const holder = spawn(process.execPath, [heavyLock, '--min-disk-gb', '0', '--name', 'long job', '--',
            process.execPath, '-e', `${marker('holding')}; setInterval(() => {}, 1000)`], { cwd: directory, env, stdio: 'ignore' });
        children.push(holder);
        const exited = new Promise<number | null>(done => holder.once('exit', done));
        let job = 0;
        await expect.poll(() => existsSync(join(directory, 'holding'))
            && (job = Number(readFileSync(join(directory, 'holding'), 'utf8'))), { timeout: 5_000 }).toBeGreaterThan(0);

        const blocked = run(['--min-disk-gb', '0', '--wait-ms', '0'], marker('blocked'));
        expect(blocked.status).toBe(1);
        expect(blocked.stderr).toContain('long job');
        holder.kill('SIGTERM');
        expect(await exited).toBe(128 + 15);
        expect(existsSync(lockDir)).toBe(false);
        expect(() => process.kill(job, 0)).toThrow();
        expect(existsSync(join(directory, 'too-full'))).toBe(false);
        expect(existsSync(join(directory, 'blocked'))).toBe(false);
    }, 20_000);
});

describe('worktree hygiene', () => {
    let root: string;
    let repo: string;
    const at = (name: string, ...path: string[]) => join(root, name, ...path);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    const commit = (cwd: string, message: string) => git(cwd, 'commit', '--no-gpg-sign', '-qm', message);

    beforeEach(async () => {
        // Personal hooks, ignore rules and signing must not shape the fixture.
        vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
        vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
        root = await temporary();
        repo = at('repo');
        await mkdir(repo);
        git(repo, 'init', '-q', '-b', 'main');
        git(repo, 'config', 'user.name', 'Fixture');
        git(repo, 'config', 'user.email', 'test@example.org');
        await file(join(repo, '.gitignore'), ['node_modules', '.nuxt', '.output', 'test-results', 'playwright-report',
            'coverage', '.or3-plugin-dev', '.nuxt-plugin-dev', '.data', '.or3', '.env', ''].join('\n'));
        await file(join(repo, 'coverage/tracked.md'));
        git(repo, 'add', '.gitignore');
        git(repo, 'add', '-f', 'coverage/tracked.md');
        commit(repo, 'fixture');
    });

    /** Backdates the files and git's own bookkeeping. */
    function age(name: string, days = 10) {
        const then = new Date(Date.now() - days * 24 * 60 * 60_000);
        const touch = (path: string) => {
            for (const entry of readdirSync(path, { withFileTypes: true })) {
                if (entry.isDirectory()) touch(join(path, entry.name));
                else lutimesSync(join(path, entry.name), then, then);
            }
            lutimesSync(path, then, then);
        };
        touch(at(name));
        touch(git(at(name), 'rev-parse', '--absolute-git-dir'));
    }

    async function worktree(name: string, caches = ['node_modules/pkg/index.js']) {
        git(repo, 'worktree', 'add', '-q', '-b', name, at(name));
        for (const path of caches) await file(at(name, path));
    }

    const everything = () => readdirSync(root, { recursive: true }).map(String)
        .filter(path => !path.startsWith(join('repo', '.git'))).sort();

    async function fixtureWorktrees() {
        await worktree('done', ['node_modules/pkg/index.js', '.nuxt/a', '.output/server/a', 'test-results/a',
            '.nuxt-plugin-dev/a', '.or3-plugin-dev/projects/p/.nuxt/a']);
        await file(at('done', '.data/sync.sqlite'), 'accounts');
        await file(at('done', '.or3/vault'), 'secret');
        await file(at('done', '.env'), 'mine');
        await file(at('external/keep'), 'shared');
        await symlink(at('external'), at('done', 'playwright-report'));
        await worktree('stateful', ['node_modules/a', '.or3-plugin-dev/projects/p/sqlite/sync.sqlite', '.output/.data/upload']);
        await worktree('dirty');
        await file(at('dirty', 'notes.txt'));
        await worktree('unmerged');
        await file(at('unmerged', 'work.txt'));
        git(at('unmerged'), 'add', 'work.txt');
        commit(at('unmerged'), 'unmerged work');
        await worktree('locked');
        git(repo, 'worktree', 'lock', at('locked'));
        // Idle and finished, but other checkouts borrow their dependencies.
        await worktree('lender', ['node_modules/pkg/index.js', 'test-results/a']);
        await worktree('vendor');
        for (const name of ['done', 'stateful', 'dirty', 'unmerged', 'locked', 'lender', 'vendor']) age(name);
        // `git gc` expiring reflogs rewrites this in every worktree; it is not use.
        const reflog = join(git(at('done'), 'rev-parse', '--absolute-git-dir'), 'logs/HEAD');
        await utimes(reflog, new Date(), new Date());
        await worktree('recent', []);
        await mkdir(at('recent', 'node_modules/@scope'), { recursive: true });
        await symlink(at('vendor', 'node_modules/pkg'), at('recent', 'node_modules/@scope/pkg'));
        await worktree('borrower', []);
        await symlink(at('lender', 'node_modules'), at('borrower', 'node_modules'));
    }

    it('only reports by default', async () => {
        await fixtureWorktrees();
        const before = everything();
        const report = runHygiene({ repo, sizes: true });
        const output = execFileSync(process.execPath, [hygiene, '--repo', repo], { encoding: 'utf8' });
        expect(everything()).toEqual(before);
        expect(report).toMatchObject({ clean: false, removed: [], pruned: false, base: 'main' });
        expect(output).toContain('Would clean (3)');
        expect(output).toContain('keeps node_modules: another checkout links into it');
        expect(output).toContain('Report only: nothing was changed.');
        expect(spawnSync(process.execPath, [hygiene, '--repo', repo, '--claen']).status).toBe(1);
        expect(everything()).toEqual(before);
    }, 20_000);

    it('cleans rebuildable caches of clean, merged, idle worktrees and nothing else', async () => {
        await fixtureWorktrees();
        const before = everything();
        const report = runHygiene({ repo, clean: true });
        const gone = ['done/node_modules', 'done/.nuxt', 'done/.output', 'done/test-results', 'done/.nuxt-plugin-dev',
            'done/.or3-plugin-dev', 'stateful/node_modules', 'lender/test-results'];
        expect(report.failed).toEqual([]);
        expect(report.removed.sort()).toEqual(gone.map(path => at(path)).sort());
        expect(everything()).toEqual(before.filter(path => !gone.some(cache => path === cache || path.startsWith(`${cache}/`))));
        expect(readFileSync(at('done', '.data/sync.sqlite'), 'utf8')).toBe('accounts');
        expect(readFileSync(at('external/keep'), 'utf8')).toBe('shared');
        expect(readFileSync(at('borrower', 'node_modules/pkg/index.js'), 'utf8')).toBe('x');
        expect(readFileSync(at('recent', 'node_modules/@scope/pkg/index.js'), 'utf8')).toBe('x');
        const reasons = Object.fromEntries(report.existing.map(entry => [entry.branch, entry.reasons]));
        expect(reasons).toMatchObject({
            dirty: ['uncommitted or untracked files'], unmerged: ['not merged into main'],
            locked: ['locked'], recent: ['recently used'],
        });
        // The worktrees themselves all stay.
        expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(10);
    }, 20_000);

    it('prunes missing folders only once no commit would be orphaned', async () => {
        await worktree('gone');
        git(repo, 'worktree', 'add', '-q', '--detach', at('detached'));
        await file(at('detached', 'only-here.txt'));
        git(at('detached'), 'add', 'only-here.txt');
        commit(at('detached'), 'only here');
        const sha = git(at('detached'), 'rev-parse', 'HEAD');
        await rm(at('gone'), { recursive: true });
        await rm(at('detached'), { recursive: true });

        const blocked = runHygiene({ repo, clean: true });
        expect(blocked.pruned).toBe(false);
        expect(blocked.missing.filter(entry => entry.unreferenced).map(entry => entry.head)).toEqual([sha]);
        expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(3);

        git(repo, 'tag', 'keep/detached', sha);
        expect(runHygiene({ repo, clean: true }).pruned).toBe(true);
        expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    }, 20_000);
});

describe('local UI image retention', () => {
    const image = (Tag: string, day: number, Repository = 'or3-production') =>
        ({ Repository, Tag, CreatedAt: `2026-03-${String(day).padStart(2, '0')} 10:00:00 -0700 MST` });
    const images = [image('ui-b', 2), image('ui-e', 5), image('latest', 1), image('ui-a', 1),
        image('ui-d', 4), image('v1.0.0', 1), image('ui-other', 1, 'or3-chat'), image('ui-c', 3)];

    it('selects only ui tags beyond the newest three', () => {
        expect(selectStaleUiImageTags(images)).toEqual(['or3-production:ui-b', 'or3-production:ui-a']);
        expect(selectStaleUiImageTags(images, { protect: ['or3-production:ui-a'] })).toEqual(['or3-production:ui-b']);
        expect(selectStaleUiImageTags(images.slice(0, 2))).toEqual([]);
    });

    it('removes them without force and never fails the deployment', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const docker = vi.fn((...args: string[]) => {
            if (args[0] === 'image') return images.map(entry => JSON.stringify(entry)).join('\n') + '\n';
            if (args[1] === 'or3-production:ui-b') throw new Error('conflict: image is being used');
            return '';
        });
        expect(pruneLocalUiImages({ docker })).toEqual(['or3-production:ui-a']);
        expect(docker.mock.calls.slice(1)).toEqual([['rmi', 'or3-production:ui-b'], ['rmi', 'or3-production:ui-a']]);
        expect(pruneLocalUiImages({ docker: () => { throw new Error('Docker is not running'); } })).toEqual([]);
        vi.restoreAllMocks();
    });
});
