// A test-only app. The release app never reads these test flags or loads check.js.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const app = resolve(process.argv[2]);
const executable = join(app, 'Contents/MacOS/OR3');
const resources = join(app, 'Contents/Resources');
assert.ok(existsSync(join(resources, 'check.js')));
const root = mkdtempSync(join(process.env.OR3_BUILD_TMP || '/private/tmp', 'or3-test-'));
const data = join(root, 'data');
const env = { HOME: root, OR3_AGENT_DATA_DIR: data, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/sh' };
const active = new Set();
const children = (pid) => {
    try {
        return execFileSync('pgrep', ['-P', String(pid), '-x', 'node'], { encoding: 'utf8' })
            .trim()
            .split('\n')
            .map(Number);
    } catch {
        return [];
    }
};
const launch = (command, args, extra = {}, log = false) => {
    const task = spawn(command, args, {
        env: { ...env, ...extra },
        stdio: ['ignore', 'ignore', log ? 'pipe' : 'ignore'],
    });
    active.add(task);
    task.once('exit', () => active.delete(task));
    task.output = '';
    task.stderr?.on('data', (chunk) => {
        const text = String(chunk);
        task.output += text;
        for (const line of text.split('\n'))
            if (line.includes('CHECK ')) console.log(line.slice(line.indexOf('CHECK ')));
    });
    return task;
};
async function waitFor(condition, seconds = 15) {
    for (let i = 0; i < seconds * 10; i++) {
        if (condition()) return;
        await delay(100);
    }
    throw Error('Timeout in app check');
}
async function run(seconds, extra = {}, check, args = []) {
    const task = launch(executable, args, { ...extra, OR3_TEST_SECONDS: String(seconds) }, true);
    const outcome = once(task, 'exit', { signal: AbortSignal.timeout((seconds + 20) * 1000) });
    if (check) await check(task);
    const [code] = await outcome;
    assert.equal(code, 0);
    if (!task.output.includes('CHECK connector stopped after crashes'))
        assert.ok(!existsSync(join(data, 'desktop.sock')));
    return task.output;
}
try {
    if (process.argv.includes('--link')) {
        const binary = process.argv[process.argv.indexOf('--link') + 1];
        assert.ok(binary && existsSync(binary), 'Pass the path to iroh-relay after --link');
        const config = join(root, 'relay.toml');
        writeFileSync(config, [
            'http_bind_addr = "127.0.0.1:26471"',
            'enable_quic_addr_discovery = false',
            'enable_metrics = false',
        ].join('\n'));
        const relay = launch(resolve(binary), ['--dev', '--config-path', config]);
        await once(relay, 'spawn');
        const result = await run(26, { OR3_AGENT_RELAY_URL: 'http://127.0.0.1:26471/' }, undefined,
            ['-siteOrigin', 'http://127.0.0.1:26472']);
        assert.ok(active.has(relay), 'Local relay exited early');
        assert.match(result, /CHECK result ok/);
        assert.match(result, /CHECK link \?dashboard=core:agents&page=agents/);
        assert.match(result, /CHECK local offer/);
        assert.match(result, /CHECK offer waiting/);
        assert.doesNotMatch(result, /CHECK forced stop|CHECK result (failed|incomplete)/);
        assert.deepEqual(result.match(/CHECK connector exit \d+/g), ['CHECK connector exit 0']);
        const stopped = once(relay, 'exit');
        relay.kill('SIGTERM');
        await stopped;
    } else if (process.argv.includes('--crashes')) {
        await run(18, {}, async (task) => {
            await waitFor(() => task.output.includes('CHECK result ok'));
            const peers = () => task.output.split('CHECK peer ').length - 1;
            for (let count = 1; count <= 3; count++) {
                const pids = children(task.pid);
                assert.equal(pids.length, 1);
                const start = Date.now();
                process.kill(pids[0], 'SIGKILL');
                if (count === 3) {
                    await waitFor(() => task.output.includes('CHECK connector stopped after crashes'));
                    await delay(4000);
                    assert.doesNotMatch(task.output, /CHECK dialog restart/);
                    assert.equal(peers(), 3);
                    assert.equal(children(task.pid).length, 0);
                } else {
                    await waitFor(() => peers() === count + 1);
                    assert.ok(Date.now() - start >= count * 1000);
                }
            }
        });
        const shell = launch(executable, [], { OR3_TEST_SECONDS: '30' }, true);
        await waitFor(() => shell.output.includes('CHECK result ok'));
        const pids = children(shell.pid);
        assert.equal(pids.length, 1);
        const ended = once(shell, 'exit');
        shell.kill('SIGKILL');
        await ended;
        await waitFor(() => {
            try {
                process.kill(pids[0], 0);
                return false;
            } catch (error) {
                return error.code === 'ESRCH';
            }
        });
        assert.ok(!existsSync(join(data, 'desktop.sock')));
    } else if (process.argv.includes('--terminal')) {
        const terminal = launch(join(resources, 'bin/node'), [
            join(resources, 'connector/dist/cli.js'),
            'start',
            '--port',
            '26371',
            '--print-url',
        ]);
        await waitFor(() => existsSync(join(data, 'open.sock')));
        const before = readFileSync(join(data, 'owner.key'));
        assert.match(await run(16), /CHECK result takeover declined/);
        assert.ok(active.has(terminal));
        const accepted = await run(20, { OR3_CHECK_TAKEOVER_PID: String(terminal.pid) });
        assert.match(accepted, /CHECK dialog take_over/);
        assert.match(accepted, /CHECK result ok/);
        assert.ok(!active.has(terminal));
        assert.ok(before.equals(readFileSync(join(data, 'owner.key'))));
        assert.ok(readdirSync(root).some((name) => name.startsWith('data.before-upgrade-')));
    } else {
        const soak = process.argv.includes('--soak');
        const result = await run(soak ? 1815 : 25, {}, async (task) => {
            await waitFor(() => task.output.includes('CHECK result ok'));
            const duplicate = launch(executable, []);
            assert.equal((await once(duplicate, 'exit', { signal: AbortSignal.timeout(5000) }))[0], 0);
            const started = Date.now();
            for (const offset of soak ? [43, 493, 973, 1513] : [9]) {
                await delay(Math.max(0, offset * 1000 - (Date.now() - started)));
                assert.ok(active.has(task));
                const pids = children(task.pid);
                assert.equal(pids.length, 1);
                process.kill(pids[0], 'SIGKILL');
                await waitFor(() => children(task.pid).some((pid) => pid !== pids[0]));
            }
        });
        assert.match(result, /CHECK screen 1/);
        assert.match(result, /CHECK dialog install/);
        assert.match(result, /CHECK paused Paused/);
        assert.match(result, /tick 9 ready 1 visible 0 tray Ready/);
        assert.match(result, /tick 11 ready 1 visible 1/);
        assert.match(result, /CHECK link \?dashboard=core:agents&page=agents/);
        assert.match(result, /CHECK settings \?dashboard=core:mac-app&page=settings/);
        assert.match(result, /CHECK title bar light ok/);
        assert.match(result, /CHECK title bar dark ok/);
        assert.doesNotMatch(result, /CHECK result (failed|incomplete)/);
        if (process.env.OR3_CHECK_SCREEN)
            copyFileSync(join(data, 'screen.png'), process.env.OR3_CHECK_SCREEN);
    }
    const again = await run(17);
    assert.match(again, /CHECK result ok [1-9]/);
    if (!process.argv.includes('--terminal')) assert.match(again, /CHECK window \{\{80, 120\}, \{1000, 700\}\}/);
    console.log('Verified quit and relaunch with completed practice turns.');
} finally {
    for (const child of active) child.kill('SIGTERM');
    if (active.size) await delay(1500);
    rmSync(root, { recursive: true, force: true });
    // Settings for this folder are kept under its hash, in macOS's own place for them.
    const settings = 'net.or3.check.' + createHash('sha256').update(data).digest('hex').slice(0, 12);
    try { execFileSync('defaults', ['delete', settings], { stdio: 'ignore' }); } catch { /* Never written. */ }
    rmSync(join(homedir(), 'Library/Preferences', settings + '.plist'), { force: true });
}
