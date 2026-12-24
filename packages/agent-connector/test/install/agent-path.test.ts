/** A Mac app opened from Finder must still find the agents a terminal would. */

import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { agentSearchPath, loginShellPath, useAgentSearchPath } from '../../src/catalog/agent-path.ts';
import { nodeProgram, sandbox, write, type Sandbox } from './helpers.ts';

const FINDER = '/usr/bin:/bin:/usr/sbin:/sbin';

let box: Sandbox;
beforeEach(() => (box = sandbox()));
afterEach(() => box.cleanup());

/** A shell whose startup does `setup` before running the command it was given. */
function shell(setup: string): Record<string, string> {
    const file = path.join(box.root, 'shell');
    write(file, `#!/bin/sh\n${setup}\neval "$2"\n`, 0o755);
    return { HOME: box.home, SHELL: file, PATH: FINDER };
}

describe('the login shell’s PATH', () => {
    it('is read through noisy startup output', async () => {
        const env = shell(`echo 'Welcome back!'; printf '\\033[31mtip\\033[0m'; echo oops >&2; PATH="/opt/theirs:$PATH"; export PATH`);
        assert.equal((await loginShellPath(env))[0], '/opt/theirs');
    });

    it('gives up on a hanging or broken shell', async () => {
        const started = Date.now();
        assert.deepEqual(await loginShellPath(shell('sleep 30'), { timeoutMs: 500 }), []);
        assert.ok(Date.now() - started < 3000);
        assert.deepEqual(await loginShellPath(shell('exit 1')), []);
        assert.deepEqual(await loginShellPath({ HOME: box.home, SHELL: path.join(box.root, 'missing') }), []);
    });

    it('does not wait for a job the startup left running', async () => {
        const started = Date.now();
        const found = await loginShellPath(shell('sleep 30 &'), { timeoutMs: 10_000 });
        assert.ok(found.includes('/usr/bin'));
        assert.ok(Date.now() - started < 3000);
    });
});

describe('where agents are looked for', () => {
    it('adds the usual install folders when started from Finder, newest nvm version first', () => {
        for (const folder of ['.local/bin', '.nvm/versions/node/v9.0.0/bin', '.nvm/versions/node/v24.1.0/bin']) {
            write(path.join(box.home, folder, 'keep'), '');
        }
        const found = agentSearchPath({ env: { PATH: FINDER }, homeDir: box.home, nodePath: '/app/node' }).split(':');
        const at = (folder: string) => found.indexOf(path.join(box.home, folder));
        assert.ok(at('.local/bin') >= 0 && at('.local/bin') < found.indexOf('/usr/bin'));
        assert.ok(at('.nvm/versions/node/v24.1.0/bin') < at('.nvm/versions/node/v9.0.0/bin'));
        assert.ok(found.includes('/app'));
    });

    it('keeps a terminal’s own order', () => {
        write(path.join(box.home, '.local', 'bin', 'keep'), '');
        const found = agentSearchPath({ env: { PATH: `${box.bin}:/usr/bin` }, homeDir: box.home }).split(':');
        assert.ok(found.indexOf(box.bin) < found.indexOf(path.join(box.home, '.local', 'bin')));
    });

    it('asks the shell once and can be applied again after an install', async () => {
        const count = path.join(box.root, 'count');
        const env = shell(`echo x >> '${count}'; PATH="${box.bin}:$PATH"; export PATH`);
        const first = await useAgentSearchPath(env, { homeDir: box.home });
        nodeProgram(path.join(box.home, '.local', 'bin', 'hermes'), '');
        const second = await useAgentSearchPath(env, { homeDir: box.home });
        assert.ok(first.split(':').includes(box.bin));
        assert.ok(second.split(':').includes(path.join(box.home, '.local', 'bin')));
        assert.equal(env.PATH, second);
        const { readFileSync } = await import('node:fs');
        assert.equal(readFileSync(count, 'utf8'), 'x\n');
    });
});
