import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { macAppLauncher } from '../../src/install/open-app.ts';
import { nodeProgram, sandbox } from './helpers.ts';

const signal = new AbortController().signal;
const current = () => {};
const ok = { code: 0, stdout: '', stderr: '' };

test('native apps use fixed paths and verified identities for the default profile', async t => {
    const box = sandbox();
    t.after(box.cleanup);
    const calls: string[][] = [];
    let trusted = true;
    const launcher = macAppLauncher({ env: box.env, installOpenClawApp: true }, async (command, args) => {
        calls.push([command, ...args]);
        return { ...ok, code: trusted ? 0 : 1 };
    });
    for (const name of ['Codex', 'Hermes', 'OpenClaw']) {
        const file = path.join(box.home, 'Applications', name + '.app');
        fs.mkdirSync(file, { recursive: true });
        const selection = { agentKey: name.toLowerCase(), profileId: 'default' };
        assert.equal(launcher.canOpenApp(selection, true), true);
        assert.equal(launcher.canOpenApp({ ...selection, profileId: '../default' }, true), false);
        await launcher.openApp(selection, signal, current, true);
        assert.equal(calls.shift()?.[0], '/usr/bin/codesign');
        assert.deepEqual(calls.shift(), ['/usr/bin/open', file]);
    }
    const codex = { agentKey: 'codex', profileId: 'default' };
    assert.equal(launcher.canOpenApp({ ...codex, profileId: 'work' }, false), false);
    assert.equal(launcher.canOpenApp({ ...codex, agentKey: 'other' }, true), false);
    trusted = false;
    await assert.rejects(launcher.openApp(codex, signal, current, false), /open_app_failed/);
    assert.deepEqual(calls.map(c => c[0]), ['/usr/bin/codesign']);
});

test('the combined ChatGPT app is checked against the Codex identity before opening', async t => {
    const box = sandbox();
    t.after(box.cleanup);
    const file = path.join(box.home, 'Applications/ChatGPT.app');
    const cli = path.join(file, 'Contents/Resources/codex-cli');
    fs.mkdirSync(cli, { recursive: true });
    const calls: string[][] = [];
    const launcher = macAppLauncher({ env: box.env }, async (command, args) => {
        calls.push([command, ...args]);
        return ok;
    });
    const selection = { agentKey: 'codex', profileId: 'default' };
    assert.equal(launcher.canOpenApp(selection, false), false);
    fs.writeFileSync(path.join(cli, 'codex-package.json'), '{}');
    await launcher.openApp(selection, signal, current, false);
    assert.deepEqual(calls, [
        ['/usr/bin/codesign', '--verify', '--strict', '-R=anchor apple generic and identifier "com.openai.codex"', file],
        ['/usr/bin/open', file],
    ]);
});

const hermes = { agentKey: 'hermes', profileId: 'work' };

test('Hermes opens the selected dashboard locally and can attach to an existing server', async t => {
    const box = sandbox();
    t.after(box.cleanup);
    const program = path.join(box.bin, 'hermes');
    nodeProgram(program, '');
    const calls: string[][] = [];
    const launcher = macAppLauncher({ env: box.env }, async (command, args) => {
        calls.push([command, ...args]);
        return { ...ok, code: calls.length === 1 ? 1 : 0 };
    });
    assert.equal(launcher.canOpenApp(hermes, false), true);
    assert.equal(launcher.canOpenApp(hermes, true), false);
    await assert.rejects(launcher.openApp(hermes, signal, current, true), /open_app_unavailable/);
    await assert.rejects(launcher.openApp(hermes, signal, current, false), /open_app_failed/);
    await launcher.openApp(hermes, signal, current, false);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], [program, '-p', 'work', 'dashboard', '--skip-build', '--host', '127.0.0.1']);
});

test('a new Hermes dashboard reports readiness before exit and stops when OR3 closes', { timeout: 6000 }, async t => {
    const box = sandbox();
    t.after(box.cleanup);
    const pid = path.join(box.home, 'pid');
    nodeProgram(path.join(box.bin, 'hermes'), `
        require('node:fs').writeFileSync('pid', String(process.pid));
        console.log('HERMES_DASHBOARD_READY port=9119');
        setInterval(() => {}, 1000);
    `);
    const launcher = macAppLauncher({ env: box.env });
    t.after(launcher.close);
    await launcher.openApp(hermes, signal, current, false);
    const processId = Number(fs.readFileSync(pid, 'utf8'));
    assert.ok(process.kill(processId, 0));
    await launcher.close();
    assert.throws(() => process.kill(processId, 0), { code: 'ESRCH' });
});

test('Hermes cancels an unresponsive launch before it is ready', async t => {
    const box = sandbox();
    t.after(box.cleanup);
    nodeProgram(path.join(box.bin, 'hermes'), 'setInterval(() => {}, 1000);');
    const launcher = macAppLauncher({ env: box.env });
    t.after(launcher.close);
    const request = new AbortController();
    const opening = launcher.openApp(hermes, request.signal, current, false);
    request.abort();
    await assert.rejects(opening, /open_app_failed/);
});
