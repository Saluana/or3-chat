#!/usr/bin/env bun

import { reservePort, runPlaywrightChild } from './e2e-launch';
import { removeFixture } from './e2e-cleanup';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function stopGroup(child: ChildProcess): void {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, 'SIGINT'); }
    catch { child.kill('SIGINT'); }
}

async function stopHost(child: ChildProcess): Promise<void> {
    stopGroup(child);
    if (child.exitCode === null && child.signalCode === null) {
        await Promise.race([
            new Promise((done) => child.once('exit', done)),
            new Promise((done) => setTimeout(done, 5000)),
        ]);
    }
    if (child.exitCode === null && child.signalCode === null && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
}

function captureHostOutput(host: ChildProcess) {
    let recent = '';
    for (const stream of [host.stdout, host.stderr]) {
        stream?.on('data', (chunk: Buffer) => {
            const line = chunk.toString().replace(/Local sign-in password: .*$/gm, 'Local sign-in password: [redacted]');
            recent = `${recent}${line}`.slice(-4000);
        });
    }
    return () => recent;
}

async function run(): Promise<number> {
    const projectRoot = resolve(import.meta.dirname, '../..');
    const fixture = await mkdtemp(join(tmpdir(), 'or3-plugin-development-e2e-'));
    const canonical = await realpath(fixture);
    const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
    const profile = join(projectRoot, '.or3-plugin-dev', 'projects', hash);
    const browserState = join(profile, 'browser-state.json');
    const port = await reservePort();
    let host: ChildProcess | null = null;
    try {
        // This disposable harness uses no personal secrets or real model billing.
        // Make the secret-store choice explicitly inside its isolated profile.
        await mkdir(profile, { recursive: true });
        await writeFile(join(profile, 'empty.env'), 'NUXT_SECRETS_PROVIDER=\n', { mode: 0o600 });
        const runId = async () => (JSON.parse(await readFile(join(profile, 'watch.json'), 'utf8')) as { runId: string }).runId;
        let firstRunId: string | undefined;
        let password = '';
        for (const restart of [false, true]) {
            if (host) await stopHost(host);
            const args = restart ? ['run', 'dev', '--port', String(port)]
                : ['run', 'dev:plugin', '--create', fixture, '--id', 'or3.live-harness', '--port', String(port)];
            host = spawn('bun', args, {
                cwd: restart ? fixture : projectRoot, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
                env: { ...process.env, CI: '1' },
            });
            const recent = captureHostOutput(host);
            let ready = false;
            for (let attempt = 0; attempt < 240; attempt += 1) {
                if (host.exitCode !== null) throw new Error(`${restart ? 'Packed SDK restart failed' : 'Development host exited early'}:\n${recent()}`);
                if (!restart) password = await readFile(join(profile, 'password'), 'utf8').then(value => value.trim(), () => '');
                if (password && await fetch(`http://127.0.0.1:${port}/admin/login`).then(response => response.ok, () => false)) {
                    ready = true;
                    break;
                }
                await new Promise(done => setTimeout(done, 500));
            }
            if (!ready) throw new Error(`${restart ? 'Packed SDK restart did not respond' : 'Development host did not start'}:\n${recent()}`);
            if (restart && await runId() === firstRunId) throw new Error('The watcher did not start a new run after restart.');
            const result = await runPlaywrightChild([
                'tests/e2e/plugin-development.spec.ts', '--workers=1', '--reporter=line',
            ], projectRoot, {
                ...process.env, PW_SKIP_WEB_SERVER: 'true', PW_PORT: String(port),
                OR3_PLUGIN_DEV_HARNESS: 'true', ...(restart ? { OR3_PLUGIN_DEV_RESTART: 'true' } : {}),
                OR3_PLUGIN_DEV_ROOT: fixture, OR3_PLUGIN_DEV_PASSWORD: password,
                OR3_PLUGIN_DEV_TEST_PROFILE: profile, OR3_PLUGIN_DEV_BROWSER_STATE: browserState,
            }, 'fail');
            if (result !== 0) {
                console.error(`${restart ? 'Restarted' : 'Development'} host recent output:\n${recent()}`);
                return result;
            }
            if (!restart) firstRunId = await runId();
        }
        return 0;
    } finally {
        if (host) await stopHost(host);
        await rm(fixture, { recursive: true, force: true });
        await removeFixture(profile, 'ignore-stat-errors');
    }
}

process.exitCode = await run();
