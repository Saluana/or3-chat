import { once } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, linkDevice, owner, toggles } from './fixture.ts';

test('open explains how to launch a missing connector without exposing socket details', (t) => {
    const { dataDir } = fixture(t);
    const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'open'], {
        encoding: 'utf8',
        env: { ...process.env, OR3_AGENT_DATA_DIR: dataDir },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(
        result.stderr.includes(
            "No OR3 connector is running on this computer. Run 'or3-agent-connector start' to launch it.",
        ),
    );
    assert.doesNotMatch(result.stderr, /ENOENT|open.sock/);
});

test('offline CLI controls the same host and preserves the private transcript', (t) => {
    const f = fixture(t);
    f.queue();
    f.store.setToggles(toggles);
    const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
    function run(...args: string[]) {
        const output = execFileSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
            encoding: 'utf8',
            env: { ...process.env, OR3_AGENT_DATA_DIR: f.dataDir },
        });
        assert.doesNotMatch(output, /Private (Agent|Thread|Prompt)|nonce|key|token/i);
        return output;
    }
    assert.match(run('status'), /^Not running\.[^]*binding connected/);
    run('pause');
    assert.equal(f.store.getHostState().paused, true);
    run('resume');
    assert.equal(f.store.getHostState().paused, false);
    run('stop-remote');
    assert.equal(f.store.getHostState().hostRemoteEnabled, false);
    const project = join(realpathSync(f.dataDir), 'project');
    mkdirSync(project);
    assert.match(run('folder', project), /New chats/);
    assert.equal(f.store.getBinding(owner, 'binding').lastFolder?.path, project);
    const refused = spawnSync(process.execPath, [cli, 'folder', '/'], {
        encoding: 'utf8', env: { ...process.env, OR3_AGENT_DATA_DIR: f.dataDir },
    });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Choose a project folder/);
    assert.equal(f.store.getBinding(owner, 'binding').lastFolder?.path, project);
    run('folder', 'default');
    assert.equal(f.store.getBinding(owner, 'binding').lastFolder, undefined);
    run('unlink', 'binding');
    assert.equal(f.store.getBinding(owner, 'binding').status, 'disconnected');
    assert.equal(f.store.listMessages(owner, f.thread.id).length, 1);
});

test('open and repeated start issue independent single-use launches over a private socket', async (t) => {
    const { spawn } = await import('node:child_process');
    const { statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const f = fixture(t);
    const env = { ...process.env, OR3_AGENT_DATA_DIR: f.dataDir };
    const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
    const child = spawn(process.execPath, [cli, 'start', '--print-url'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exit = once(child, 'exit');
    let output = '',
        err = '';
    child.stdout.on('data', (part) => {
        output += part;
    });
    child.stderr.on('data', (part) => {
        err += part;
    });
    try {
        await t.waitFor(() => assert.ok(output.includes('#or3-agent=') || child.exitCode !== null), { timeout: 5000 });
        assert.equal(child.exitCode, null, err);
        assert.equal(statSync(join(f.dataDir, 'open.sock')).mode & 0o777, 0o600);
        assert.match(execFileSync(process.execPath, [cli, 'status'], { env, encoding: 'utf8' }), /^Running\./);
        const urls = [
            output.split('\n')[0],
            ...['open', 'start'].map((command) =>
                execFileSync(process.execPath, [cli, command, '--print-url'], {
                    env,
                    encoding: 'utf8',
                    timeout: 4000,
                }).trim(),
            ),
        ];
        assert.equal(new Set(urls).size, 3);
        for (const url of urls) {
            const { origin, hash } = new URL(url);
            assert.equal(origin, new URL(urls[0]).origin);
            const [port, nonce] = hash.slice('#or3-agent='.length).split('.');
            const exchange = () =>
                fetch('http://127.0.0.1:' + port + '/api/local/session/exchange', {
                    method: 'POST',
                    headers: { origin, 'content-type': 'application/json' },
                    body: JSON.stringify({ nonce }),
                });
            assert.equal((await exchange()).status, 200);
            assert.equal((await exchange()).status, 401);
        }
    } finally {
        child.kill('SIGTERM');
        await exit;
    }
});

test('stop-remote fences every grant even with an unreadable private record', async (t) => {
    const { DatabaseSync } = await import('node:sqlite');
    const f = fixture(t);
    f.store.setToggles(toggles);
    const deviceId = linkDevice(f.store);
    assert.ok(f.store.linkedDevice(deviceId));
    const broken = f.approval(),
        healthy = f.approval();
    const db = new DatabaseSync(f.store.databasePath);
    try {
        db.prepare("UPDATE approvals SET payload='corrupt' WHERE id=?").run(broken.approvalId);
    } finally {
        db.close();
    }
    execFileSync(process.execPath, [fileURLToPath(new URL('../../src/cli.ts', import.meta.url)), 'stop-remote'], {
        env: { ...process.env, OR3_AGENT_DATA_DIR: f.dataDir },
    });
    assert.equal(f.store.getHostState().hostRemoteEnabled, false);
    assert.equal(f.store.getHostState().hostGeneration, 1);
    assert.equal(f.store.getApproval(owner, healthy.approvalId).status, 'pending');
    f.store.setToggles(toggles);
    assert.equal(f.store.linkedDevice(deviceId), undefined);
});
