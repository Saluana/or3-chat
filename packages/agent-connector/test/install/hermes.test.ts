/** The installer is exercised with a stand-in for Hermes's script and command. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { detectLocalAgents } from '../../src/catalog/detector.ts';
import { createHermesInstaller, HERMES_SOURCE } from '../../src/install/hermes.ts';
import type { HermesOptions } from '../../src/install/hermes.ts';
import type { InstallerOptions } from '../../src/install/shared.ts';
import { AgentApi } from '../../src/server/agent-api.ts';
import { JournalStore } from '../../src/storage/index.ts';
import { failure, FAKE_ACP, listenInRange, picture, run, sandbox, write, type Sandbox } from './helpers.ts';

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
    repository)
        if [ -f "$HOME/test-progress" ]; then
            git clone test || exit 1
            git -C "$HOME/.hermes/.hermes-clone-test/tree" checkout --detach test || exit 1
        fi
        mkdir -p "$agent" && cp "$HOME/fake-hermes.js" "$agent/hermes.js" ;;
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
const root = process.env.HERMES_HOME || path.join(process.env.HOME, '.hermes');
const args = process.argv.slice(2);
const profile = args[0] === '-p' ? args.splice(0, 2)[1] : 'default';
const home = profile === 'default' ? root : path.join(root, 'profiles', profile);
const file = path.join(home, 'config.json');
const config = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
const [command, action, key, value] = args;
if (command === 'acp') {
    ${FAKE_ACP}
} else if (command === 'auth') {
    fs.appendFileSync(path.join(process.env.HOME, 'auth.log'), process.argv.slice(2).join(' ') + '\\n');
    if (fs.existsSync(path.join(process.env.HOME, 'auth-waits'))) {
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
/** A free port stands in for the one ChatGPT's sign-in uses, which may be busy for real. */
let signInPort: number;
beforeEach(async () => {
    const free = net.createServer();
    signInPort = await listenInRange(free);
    await new Promise((done) => free.close(done));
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
    createHermesInstaller({ env: box.env, homeDir: box.home, ...options }, { ...fake, signInPort, ...hermes });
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

    const agents = () =>
        process.platform === 'darwin'
            ? path.join(box.home, 'Library', 'Application Support', 'OR3', 'agents')
            : path.join(box.home, '.local', 'share', 'or3', 'agents');
    /** Nothing left that would run, or that looks like a finished install. */
    const nothingInstalled = () => {
        assert.equal(fs.existsSync(command()), false, 'no command');
        const own = path.join(agents(), 'hermes');
        assert.deepEqual(
            fs.existsSync(own) ? fs.readdirSync(own).filter((name) => name !== 'state.json') : [],
            [],
            'no leftovers',
        );
    };

    it('shows measured progress per Git step and no made-up percentages between steps', async () => {
        write(path.join(box.home, 'test-progress'), 'yes');
        const git = path.join(box.bin, 'git');
        write(git, `#!/bin/sh
case "$*" in
    'clone --progress test') printf 'Receiving objects:  42%% (42/100), 12.50 MiB | 1 MiB/s\\r' >&2 ;;
    "-C $HOME/.hermes/.hermes-clone-test/tree checkout --progress --detach test")
        mkdir -p "$2/.git/objects/pack"
        dd if=/dev/zero of="$2/.git/objects/pack/tmp_pack_test" bs=1024 count=512 2>/dev/null
        sleep 1.3
        printf 'Updating files:  20%% (2/10)\\r' >&2 ;;
    *) exit 1 ;;
esac`);
        fs.chmodSync(git, 0o700);
        const { reports } = await run(installer());
        assert.deepEqual(reports.flatMap(r => r.progress ?? []), [0, 0.42, 0.2, 1]);
        assert.ok(reports.some(r => r.sentence === 'Downloading Hermes 42% (12.50 MiB)'));
        assert.ok(reports.some(r => r.sentence === 'Downloading Hermes files (0.5 MiB)' && r.progress === undefined));
        assert.ok(reports.some(r => r.sentence === 'Writing Hermes files 20%'));
    });

    it('downloads the installer itself and refuses a half, missing or unreachable one', async () => {
        let fault: 'none' | 'cut' | 'short' | 'missing' = 'cut';
        const server = http.createServer((_request, response) => {
            if (fault === 'missing') return void response.writeHead(404).end();
            if (fault === 'short') return void response.end(SCRIPT.slice(0, 100));
            response.writeHead(200, { 'content-length': SCRIPT.length });
            if (fault === 'none') return void response.end(SCRIPT);
            response.write(SCRIPT.slice(0, 100));
            setTimeout(() => response.destroy(), 20);
        });
        const port = await listenInRange(server);
        const real = (scriptUrl: string) => installer({}, { download: undefined, source: { ...fake.source!, scriptUrl } });
        const url = `http://127.0.0.1:${port}/install.sh`;
        try {
            for (const [kind, sentence] of [['cut', /internet connection/], ['short', /didn't match/], ['missing', /internet connection/]] as const) {
                fault = kind;
                assert.match(await failure(run(real(url))), sentence, kind);
                nothingInstalled();
                assert.equal(fs.existsSync(path.join(box.home, 'stages.log')), false, kind);
            }
            assert.match(await failure(run(real('http://127.0.0.1:1/install.sh'))), /internet connection/);
            fault = 'none';
            assert.equal((await run(real(url))).phase, 'needs_sign_in');
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });

    it('says why a stage failed: the connection or the permissions', async () => {
        for (const [error, sentence] of [
            ["fatal: unable to access 'https://github.com/': Could not resolve host: github.com", /internet connection/],
            ['mkdir: /somewhere: Permission denied', /allowed to write/],
        ] as const) {
            write(path.join(box.home, 'fail-repository'), error);
            assert.match(await failure(run(installer())), sentence);
            nothingInstalled();
        }
    });

    it('says the disk is full when writing the installer fails, and Try again works', async () => {
        const writeFile = fs.writeFileSync;
        const full = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFile>) => {
            if (typeof args[0] === 'number') throw Object.assign(new Error('write failed'), { code: 'ENOSPC' });
            writeFile(...args);
        });
        try {
            assert.match(await failure(run(installer())), /free space/);
        } finally {
            full.mock.restore();
        }
        nothingInstalled();
        assert.equal(fs.existsSync(path.join(box.home, 'stages.log')), false);
        assert.equal((await run(installer())).phase, 'needs_sign_in');
    });

    it('says so when it may not write', { skip: process.getuid?.() === 0 }, async () => {
        fs.mkdirSync(path.dirname(agents()), { recursive: true });
        fs.chmodSync(path.dirname(agents()), 0o500);
        assert.match(await failure(run(installer())), /allowed to write/);
        nothingInstalled();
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
            onReport: (report) => report.sentence.startsWith('Downloading what Hermes needs') && setTimeout(() => controller.abort(), 200),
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

    it('does not start when only a typed code would work', async () => {
        await run(installer());
        const other = net.createServer().listen(signInPort, '127.0.0.1');
        await new Promise((done) => other.once('listening', done));
        try {
            assert.match(await failure(signIn()), /Another sign-in is open/);
            assert.equal(fs.existsSync(path.join(box.home, 'auth.log')), false);
        } finally {
            other.close();
        }
    });

    it('goes from the app’s request to Hermes’s own browser sign-in, and can be cancelled', async () => {
        await run(installer());
        const dataDir = path.join(box.root, 'data');
        const store = new JournalStore({ dataDir, hostName: 'Test' });
        store.claimForeground();
        const api = new AgentApi({ store, installers: [installer()] });
        await api.start();
        try {
            store.setToggles({ userEnabled: true });
            const window = api.connect({ kind: 'owner', from: 'window' });
            const installs = async () => ((await window.request({ method: 'GET', path: '/api/installs' })).body as any).installs;
            const ask = (signal?: AbortSignal) =>
                window.request({ method: 'POST', path: '/api/sign-in', body: { agentKey: 'hermes' }, signal });
            const started = () => fs.existsSync(path.join(box.home, 'auth.log'));

            write(path.join(box.home, 'auth-waits'), '');
            const controller = new AbortController();
            const waiting = ask(controller.signal);
            while (!started()) await new Promise((done) => setTimeout(done, 10));
            assert.equal((await installs())[0].sentence, 'Finish signing in to ChatGPT in your browser.');
            controller.abort();
            assert.notEqual((await waiting).status, 200);
            assert.deepEqual(await installs(), []);
            assert.equal(card().prerequisiteHint, 'Hermes is installed. Sign in to start.');

            fs.rmSync(path.join(box.home, 'auth-waits'));
            const work = path.join(box.home, '.hermes', 'profiles', 'work');
            write(path.join(work, 'config.yaml'), '');
            const named = await window.request({
                method: 'POST', path: '/api/sign-in', body: { agentKey: 'hermes', profileId: 'work' },
            });
            assert.equal(named.status, 200);
            assert.ok(fs.existsSync(path.join(work, 'auth.json')));
            assert.equal(JSON.parse(fs.readFileSync(path.join(work, 'config.json'), 'utf8'))['model.provider'], 'openai-codex');
            assert.equal(fs.existsSync(path.join(box.home, '.hermes', 'auth.json')), false);
            assert.equal(card().prerequisiteHint, 'Hermes is installed. Sign in to start.');
            assert.equal((await ask()).status, 200);
            assert.equal((await installs())[0].phase, 'ready');
            assert.match(fs.readFileSync(path.join(box.home, 'auth.log'), 'utf8'), /^-p default auth add openai-codex --browser --label OR3$/m);
            assert.notEqual(card().prerequisiteHint, 'Hermes is installed. Sign in to start.');
            assert.equal(config()['model.provider'], 'openai-codex');
        } finally {
            await api.close();
            store.close();
        }
    });
});
