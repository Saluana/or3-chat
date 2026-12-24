/** The installer is exercised with a stand-in for Hermes's script and command. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { detectLocalAgents } from '../../src/catalog/detector.ts';
import { createHermesInstaller, HERMES_SOURCE } from '../../src/install/hermes.ts';
import type { HermesOptions } from '../../src/install/hermes.ts';
import type { InstallerOptions } from '../../src/install/shared.ts';
import { failure, FAKE_ACP, picture, run, sandbox, write, type Sandbox } from './helpers.ts';

const SCRIPT = `#!/bin/bash
agent="\${HERMES_HOME:-$HOME/.hermes}/hermes-agent"
if [ "$1" = --manifest ]; then
    printf '{"stages":[{"name":"prerequisites"},{"name":"repository"},{"name":"venv"},{"name":"python-deps"},{"name":"config"},{"name":"products"},{"name":"setup"},{"name":"gateway"},{"name":"complete"}]}'
    exit 0
fi
stage="$2"
echo "$*" >> "$HOME/stages.log"
if [ -f "$HOME/fail-$stage" ]; then
    cat "$HOME/fail-$stage" >&2
    echo '{"ok":false,"reason":"stage failed"}'
    exit 1
fi
[ -f "$HOME/hang-$stage" ] && sleep 60
case "$stage" in
    repository) mkdir -p "$agent" && cp "$HOME/fake-hermes.js" "$agent/hermes.js" ;;
    products)
        mkdir -p "$HOME/.local/bin"
        printf '#!/bin/sh\\nexec "%s" "%s" "$@"\\n' "$(command -v node)" "$agent/hermes.js" > "$HOME/.local/bin/hermes"
        chmod +x "$HOME/.local/bin/hermes"
        ;;
esac
echo "log line"
echo "{\\"ok\\":true,\\"stage\\":\\"$stage\\"}"
`;

const HERMES = `
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HERMES_HOME || path.join(process.env.HOME, '.hermes');
const file = path.join(home, 'config.json');
const config = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
const [command, action, key, value] = process.argv.slice(2);
if (command === 'acp') {
    ${FAKE_ACP}
} else if (command === 'auth') {
    if (fs.existsSync(path.join(process.env.HOME, 'port-busy'))) {
        console.log('Open https://auth.openai.com/codex/device and enter the code');
        setTimeout(() => {}, 60000);
    } else {
        fs.writeFileSync(path.join(home, 'auth.json'), '{}');
    }
} else if (action === 'get') {
    const found = config()[key];
    if (found === undefined) process.exit(1);
    console.log(found);
} else if (action === 'set') {
    fs.writeFileSync(file, JSON.stringify({ ...config(), [key]: value }));
}
`;

let box: Sandbox;
beforeEach(() => {
    box = sandbox();
    box.env.PATH = `${path.join(box.home, '.local', 'bin')}:${box.env.PATH}`;
    write(path.join(box.home, 'fake-hermes.js'), HERMES);
});
afterEach(() => box.cleanup());

const fake: HermesOptions = {
    source: {
        ...HERMES_SOURCE,
        scriptSha256: createHash('sha256').update(SCRIPT).digest('hex'),
        downloadBytes: 1000,
        diskBytes: 1000,
    },
    download: async () => Buffer.from(SCRIPT),
};
const installer = (options: InstallerOptions = {}, hermes: HermesOptions = {}) =>
    createHermesInstaller({ env: box.env, homeDir: box.home, ...options }, { ...fake, ...hermes });
const command = () => path.join(box.home, '.local', 'bin', 'hermes');
const config = () => JSON.parse(fs.readFileSync(path.join(box.home, '.hermes', 'config.json'), 'utf8'));
const card = () =>
    detectLocalAgents({ env: box.env, homeDir: box.home, includeSimulated: false }).find((c) => c.agentKey === 'hermes')!;

describe('installing Hermes', () => {
    it('plans without changing anything, runs only the reviewed stages and ends at sign-in', async () => {
        const hermes = installer();
        const before = picture(box.home);
        assert.equal((await hermes.plan(new AbortController().signal))?.kind, 'install');
        assert.deepEqual(picture(box.home), before);

        const done = await run(hermes);
        assert.equal(done.phase, 'needs_sign_in');
        const stages = fs.readFileSync(path.join(box.home, 'stages.log'), 'utf8').trim().split('\n');
        assert.deepEqual(
            stages.map((line) => line.split(' ')[1]),
            ['prerequisites', 'repository', 'venv', 'python-deps', 'config', 'products', 'complete'],
        );
        for (const line of stages) assert.ok(line.includes(`--non-interactive --channel stable --commit ${HERMES_SOURCE.commit}`));
        assert.equal(await hermes.plan(new AbortController().signal), undefined);
        assert.equal(card().prerequisiteHint, 'Hermes is installed. Sign in to start.');
    });

    it('does not run a script that changed, and says so without a connection', async () => {
        const changed = installer({}, { download: async () => Buffer.from(`${SCRIPT}\necho extra`) });
        assert.match(await failure(run(changed)), /didn't match/);
        assert.equal(fs.existsSync(path.join(box.home, 'stages.log')), false);

        const offline = installer({}, {
            download: async () => {
                throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
            },
        });
        assert.match(await failure(run(offline)), /internet connection/);
        assert.equal(fs.existsSync(command()), false);
    });

    it('checks for space first and reads a full disk', async () => {
        assert.match(await failure(run(installer({ freeBytes: () => 10 }))), /free space/);
        write(path.join(box.home, 'fail-python-deps'), 'write error: No space left on device');
        assert.match(await failure(run(installer())), /free space/);
    });

    it('refuses while Hermes is running', async () => {
        assert.match(await failure(run(installer({ isAgentRunning: () => true }))), /Disconnect Hermes first/);
    });

    it('takes back its own command when a stage fails, and Try again finishes the job', async () => {
        write(path.join(box.home, 'fail-complete'), 'boom');
        const hermes = installer();
        await failure(run(hermes));
        assert.equal(fs.existsSync(command()), false);
        assert.equal(card().prerequisiteHint, 'OR3 has not finished installing Hermes.');
        fs.rmSync(path.join(box.home, 'fail-complete'));
        assert.equal((await run(hermes)).phase, 'needs_sign_in');
    });

    it('leaves a command it did not create', async () => {
        write(command(), '#!/bin/sh\nexit 1\n', 0o755);
        // Someone's own `hermes` means there is nothing to install.
        assert.equal(await installer().plan(new AbortController().signal), undefined);
    });

    it('can be cancelled at every step, including in the middle of a stage', async () => {
        for (let stop = 1; ; stop++) {
            const controller = new AbortController();
            let seen = 0;
            const job = run(installer(), {
                signal: controller.signal,
                onReport: () => ++seen === stop && controller.abort(),
            });
            if (await job.then(() => true, () => false)) break;
            await assert.rejects(job, { name: 'AbortError' });
            assert.equal(fs.existsSync(command()), false, `cancelled at report ${stop}`);
        }
        await installer().remove();
        fs.rmSync(command());
        fs.rmSync(path.join(box.home, '.hermes'), { recursive: true });

        write(path.join(box.home, 'hang-python-deps'), '');
        const controller = new AbortController();
        const job = run(installer(), {
            signal: controller.signal,
            onReport: (report) => report.progress === 0.25 && setTimeout(() => controller.abort(), 200),
        });
        const started = Date.now();
        await assert.rejects(job, { name: 'AbortError' });
        assert.ok(Date.now() - started < 10_000);
    });

    it('cleans up after a crash in the middle', async () => {
        const root =
            process.platform === 'darwin'
                ? path.join(box.home, 'Library', 'Application Support', 'OR3', 'agents', 'hermes')
                : path.join(box.home, '.local', 'share', 'or3', 'agents', 'hermes');
        write(path.join(root, 'state.json'), JSON.stringify({ incomplete: true, createdLauncher: true }));
        write(path.join(root, '.staging-dead', 'install.sh'), '');
        write(command(), `#!/bin/sh\nexec node "${path.join(box.home, '.hermes', 'hermes-agent', 'x')}"\n`, 0o755);
        const hermes = installer();
        await hermes.recover();
        assert.equal(fs.existsSync(command()), false);
        assert.deepEqual(fs.readdirSync(root), ['state.json']);
        assert.equal((await hermes.plan(new AbortController().signal))?.kind, 'install');
    });

    it('hands over when there is a Hermes folder it did not create', async () => {
        write(path.join(box.home, '.hermes', 'hermes-agent', 'mine'), 'mine');
        const opened: string[] = [];
        const hermes = installer(
            {
                openLink: async (url) => {
                    opened.push(url);
                    write(command(), '#!/bin/sh\n', 0o755);
                },
            },
            { pollMs: 10 },
        );
        const done = await run(hermes);
        assert.equal(done.plan.kind, 'hand_over');
        assert.equal(done.phase, 'ready');
        assert.equal(opened.length, 1);
        assert.equal(fs.readFileSync(path.join(box.home, '.hermes', 'hermes-agent', 'mine'), 'utf8'), 'mine');
    });

    it('removes only its own notes', async () => {
        const hermes = installer();
        await run(hermes);
        const hermesFolder = picture(path.join(box.home, '.hermes'));
        await hermes.remove();
        assert.deepEqual(picture(path.join(box.home, '.hermes')), hermesFolder);
        assert.ok(fs.existsSync(command()));
    });
});

describe('signing in to Hermes', () => {
    const signIn = async () => {
        const phases: string[] = [];
        await installer().signIn((report) => phases.push(report.phase), new AbortController().signal);
        return phases;
    };

    it('uses the browser and picks ChatGPT only when nothing was chosen', async () => {
        await run(installer());
        write(path.join(box.home, '.hermes', 'config.json'), JSON.stringify({ 'model.default': 'vendor/model', 'model.provider': 'auto' }));
        assert.deepEqual(await signIn(), ['needs_sign_in', 'ready']);
        assert.deepEqual(config(), { 'model.default': HERMES_SOURCE.signInModel, 'model.provider': 'openai-codex' });

        write(path.join(box.home, '.hermes', 'config.json'), JSON.stringify({ 'model.default': 'mine', 'model.provider': 'other' }));
        await signIn();
        assert.deepEqual(config(), { 'model.default': 'mine', 'model.provider': 'other' });
    });

    it('stops when only a typed code would work', async () => {
        await run(installer());
        write(path.join(box.home, 'port-busy'), '');
        const started = Date.now();
        assert.match(await failure(signIn()), /Another sign-in is open/);
        assert.ok(Date.now() - started < 10_000);
    });
});
