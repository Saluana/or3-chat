import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, symlinkSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReadinessPoller, superviseDevelopment, watchOwnerProcess } from '../restart-supervisor';

const directories: string[] = [];
const processes: number[] = [];

function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
}

afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const pid of processes.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function temporary(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'or3-supervisor-'));
    directories.push(directory);
    return directory;
}

function own(child: ChildProcess): ChildProcess {
    processes.push(child.pid!);
    return child;
}

/** A CLI dependency that stays running until its close handle is awaited. */
async function fakeNuxtCli(root: string): Promise<void> {
    const cli = join(root, 'node_modules/@nuxt/cli');
    await mkdir(cli, { recursive: true });
    await writeFile(join(cli, 'package.json'), JSON.stringify({ name: '@nuxt/cli', type: 'module', exports: './index.mjs' }));
    await writeFile(join(cli, 'index.mjs'), `import { writeFileSync } from 'node:fs';
        export async function runCommand() {
            const server = setInterval(() => {}, 1000);
            writeFileSync('started', String(process.pid));
            return { result: { close: async () => { clearInterval(server); writeFileSync('closed', 'closed'); } } };
        }`);
}

async function startedPid(root: string): Promise<number> {
    let pid = 0;
    await expect.poll(async () => (pid = Number(await readFile(join(root, 'started'), 'utf8').catch(() => ''))),
        { timeout: 15_000 }).toBeGreaterThan(0);
    processes.push(pid);
    return pid;
}

async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    await new Promise<void>(done => server.close(() => done()));
    return port;
}

describe('readiness probe backoff', () => {
    it('polls each second until ready, then every ten, and snaps back on failure or restart', async () => {
        vi.useFakeTimers();
        let ready = false;
        const probe = vi.fn(async () => { if (!ready) throw new Error('not ready'); });
        const poller = createReadinessPoller(probe);
        const advance = async (ms: number, calls: number) => {
            await vi.advanceTimersByTimeAsync(ms);
            expect(probe).toHaveBeenCalledTimes(calls);
        };
        await advance(999, 0);
        await advance(2_001, 3);
        ready = true;
        await advance(1_000, 4);
        await advance(9_999, 4);
        await advance(1, 5);
        ready = false;
        await advance(10_000, 6); // the failure
        await advance(1_000, 7);
        ready = true;
        await advance(1_000, 8); // healthy again
        await advance(2_000, 8);
        poller.reset(); // a restart
        await advance(1_000, 9);
        poller.stop();
        await advance(60_000, 9);
    });

    it('does not overlap probes or back off on an answer from before a restart', async () => {
        vi.useFakeTimers();
        let answer!: () => void;
        const probe = vi.fn(() => new Promise<void>(done => { answer = done; }));
        const poller = createReadinessPoller(probe, { unreadyMs: 100, readyMs: 10_000 });
        await vi.advanceTimersByTimeAsync(100);
        poller.reset();
        await vi.advanceTimersByTimeAsync(500);
        expect(probe).toHaveBeenCalledTimes(1);
        answer(); // the old process reports ready
        await vi.advanceTimersByTimeAsync(100);
        expect(probe).toHaveBeenCalledTimes(2);
        poller.stop();
    });
});

describe('opt-in owner watch', () => {
    it('reports an exited owner once, treats EPERM as alive and ignores unusable values', async () => {
        vi.useFakeTimers();
        const failWith = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
        const kill = vi.spyOn(process, 'kill').mockImplementation(failWith('EPERM'));
        const onExit = vi.fn();
        for (const value of [undefined, '', '0', '1', '-5', '2.5', 'owner']) watchOwnerProcess(value, onExit);
        await vi.advanceTimersByTimeAsync(4_000);
        expect(kill).not.toHaveBeenCalled();

        const unwatch = watchOwnerProcess('4242', onExit);
        await vi.advanceTimersByTimeAsync(4_000);
        expect(kill).toHaveBeenCalledWith(4242, 0);
        expect(onExit).not.toHaveBeenCalled();
        kill.mockImplementation(failWith('ESRCH'));
        await vi.advanceTimersByTimeAsync(6_000);
        expect(onExit).toHaveBeenCalledTimes(1);
        unwatch();

        watchOwnerProcess('4243', onExit)();
        await vi.advanceTimersByTimeAsync(4_000);
        expect(onExit).toHaveBeenCalledTimes(1);
    });
});

describe.skipIf(process.platform === 'win32')('owned development processes', () => {
    it('backs off once the app is ready and stops its child on SIGHUP', async () => {
        const root = await temporary();
        const receipt = join(root, 'child');
        await writeFile(join(root, 'app.mjs'), `import { writeFileSync } from 'node:fs';
            writeFileSync(${JSON.stringify(receipt)}, process.pid + ' ' + process.env.OR3_DEV_SUPERVISOR_PID);
            setInterval(() => {}, 1000);`);
        await writeFile(join(root, '.env'), '');
        let probes = 0;
        const app = createServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ status: ++probes < 3 ? 'starting' : 'ready' }));
        });
        await new Promise<void>(done => app.listen(0, '127.0.0.1', done));
        const existing = new Set(process.listeners('SIGHUP'));
        const added = () => process.listeners('SIGHUP').filter(listener => !existing.has(listener));
        const controller = new AbortController();
        const running = superviseDevelopment({
            signal: controller.signal, root, runtime: process.execPath, args: [join(root, 'app.mjs')],
            origin: `http://127.0.0.1:${(app.address() as { port: number }).port}`, envFile: join(root, '.env'),
            environment: async () => ({ ...process.env, OR3_DEV_RESTART_STATE_DIR: join(root, 'state') }),
            probeIntervals: { unreadyMs: 20, readyMs: 30_000 },
        });
        try {
            await expect.poll(() => existsSync(receipt) && probes >= 3, { timeout: 5_000 }).toBe(true);
            await new Promise(done => setTimeout(done, 300));
            expect(probes).toBe(3);
            const [pid, owner] = (await readFile(receipt, 'utf8')).split(' ').map(Number);
            processes.push(pid!);
            expect(owner).toBe(process.pid);
            // Calling only the supervisor's listener leaves the test runner's alone.
            expect(added()).toHaveLength(1);
            (added()[0] as () => void)();
            await expect(running).resolves.toBe(0);
            expect(alive(pid!)).toBe(false);
            expect(added()).toHaveLength(0);
        } finally {
            controller.abort();
            await running.catch(() => {});
            app.closeAllConnections();
            await new Promise<void>(done => app.close(() => done()));
        }
    });

    it.each([['named by the supervisor', true], ['that is only its parent', false]])(
        'closes the detached child when the owner %s is killed outright', async (_name, named) => {
            const root = await temporary();
            await fakeNuxtCli(root);
            await copyFile(resolve('shared/dev/nuxt-child.mjs'), join(root, 'nuxt-child.mjs'));
            await writeFile(join(root, 'owner.mjs'), `import { spawn } from 'node:child_process';
                spawn(process.execPath, ['nuxt-child.mjs'], { detached: true, stdio: 'ignore',
                    env: { ...process.env, OR3_DEV_SUPERVISOR_PID: ${named ? 'String(process.pid)' : "''"} } }).unref();
                setInterval(() => {}, 1000);`);
            const owner = own(spawn(process.execPath, ['owner.mjs'], { cwd: root, stdio: 'ignore' }));
            const pid = await startedPid(root);
            await new Promise(done => setTimeout(done, 2_500));
            expect(existsSync(join(root, 'closed'))).toBe(false);
            owner.kill('SIGKILL');
            await expect.poll(() => existsSync(join(root, 'closed')), { timeout: 6_000 }).toBe(true);
            await expect.poll(() => alive(pid), { timeout: 3_000 }).toBe(false);
        }, 25_000);

    // The real launcher, supervisor and owned child; only the Nuxt CLI is replaced.
    it.each(['a closed terminal (SIGHUP)', 'its opt-in owner exiting'])('`dev` closes Nuxt on %s', async stop => {
        const root = await temporary();
        await fakeNuxtCli(root);
        await mkdir(join(root, 'bin'));
        await mkdir(join(root, 'shared/dev'), { recursive: true });
        await mkdir(join(root, 'node_modules/nuxt/bin'), { recursive: true });
        await copyFile(resolve('shared/dev/nuxt-child.mjs'), join(root, 'shared/dev/nuxt-child.mjs'));
        await writeFile(join(root, 'package.json'), '{}');
        await writeFile(join(root, 'node_modules/nuxt/package.json'), JSON.stringify({ name: 'nuxt', bin: { nuxt: './bin/nuxt.mjs' } }));
        await writeFile(join(root, 'node_modules/nuxt/bin/nuxt.mjs'), '');
        symlinkSync(process.execPath, join(root, 'bin/node'));
        const owner = own(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
        const byOwner = stop.startsWith('its');
        const launcher = own(spawn(process.execPath, ['--import', import.meta.resolve('tsx'),
            resolve('scripts/cli/dev.ts'), '--port', String(await freePort())], {
            cwd: root, stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                PATH: join(root, 'bin'), CI: '1', SSR_AUTH_ENABLED: 'false', NUXT_SECRETS_PROVIDER: '',
                OR3_LOCAL_PROVIDERS: 'false', NODE_OPTIONS: '',
                ...(byOwner ? { OR3_DEV_OWNER_PID: String(owner.pid) } : {}),
            },
        }));
        let errors = '';
        launcher.stderr!.on('data', chunk => { errors += String(chunk); });
        const exited = new Promise<number | string | null>(done => launcher.once('exit', (code, signal) => done(code ?? signal)));
        const pid = await startedPid(root);
        if (byOwner) owner.kill('SIGKILL');
        else launcher.kill('SIGHUP');
        expect(await exited, errors).toBe(0);
        expect(existsSync(join(root, 'closed'))).toBe(true);
        expect(alive(pid)).toBe(false);
    }, 25_000);
});
