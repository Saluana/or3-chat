/** The installer is exercised with a stand-in for the `openclaw` command and the shipped plugin. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hasOpenClawChannel } from '../../src/catalog/detector.ts';
import { nodeFsProbe } from '../../src/catalog/executables.ts';
import { managedAgentsDir } from '../../src/catalog/managed.ts';
import { publishRuntime } from '../../src/install/openclaw-runtime.ts';
import { createOpenClawInstaller, OPENCLAW_DOWNLOAD_PAGE } from '../../src/install/openclaw.ts';
import type { InstallerOptions } from '../../src/install/shared.ts';
import { failure, listenInRange, nodeProgram, picture, run, sandbox, write, type Sandbox } from './helpers.ts';

const PLUGIN = fileURLToPath(new URL('../../../openclaw-or3', import.meta.url));

const OPENCLAW = `
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(process.env.HOME, '.openclaw');
const file = path.join(dir, 'openclaw.json');
const extension = path.join(dir, 'extensions', 'or3-runs');
const args = process.argv.slice(2);
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (config) => fs.writeFileSync(file, JSON.stringify(config, null, 2));
fs.appendFileSync(path.join(process.env.HOME, 'calls.log'), args.join(' ') + '\\n');
const flag = (name) => fs.existsSync(path.join(process.env.HOME, name));
if (flag('fail-' + args.slice(0, 2).join('-'))) {
    console.error('that did not work');
    process.exit(1);
}
const [group, action, name, value] = args;
// Someone saves a change of their own while OR3 only looks.
if (action === 'inspect' && flag('edited-meanwhile')) save({ ...read(), mine: 1 });
if (group === '--version') console.log('OpenClaw 2026.12.1');
else if (group === 'gateway') process.exit(0);
else if (group === 'plugins') {
    if (action === 'install' && name === '--help') console.log('--force --accept-capabilities');
    else if (action === 'install' && flag('no-replace')) process.exit(0);
    else if (action === 'install') {
        fs.mkdirSync(extension, { recursive: true });
        for (const copy of ['package.json', 'openclaw.plugin.json']) {
            fs.copyFileSync(path.join(name, copy), path.join(extension, copy));
        }
        const config = read();
        config.plugins = { ...config.plugins, entries: { ...config.plugins?.entries, 'or3-runs': { enabled: true } } };
        save(config);
    } else if (action === 'enable') save(read());
    else if (action === 'inspect') console.log('[plugins] loading\\n{"plugin":{"status":"' + (flag('broken') ? 'error' : 'loaded') + '"}}');
    else if (action === 'uninstall') {
        fs.rmSync(extension, { recursive: true, force: true });
        const config = read();
        delete config.plugins?.entries?.['or3-runs'];
        if (config.plugins?.allow) config.plugins.allow = config.plugins.allow.filter((id) => id !== 'or3-runs');
        delete config.channels?.or3;
        save(config);
    }
} else if (group === 'config' && action === 'get') {
    const allow = read().plugins?.allow;
    if (!allow) process.exit(1);
    console.log(JSON.stringify(allow));
} else if (group === 'config' && action === 'set') {
    const config = read();
    const keys = name.split('.');
    let at = config;
    for (const key of keys.slice(0, -1)) at = at[key] ??= {};
    at[keys.at(-1)] = value === 'true' ? true : value.startsWith('[') ? JSON.parse(value) : value;
    save(config);
}
`;

const ORIGINAL = `{\n    "agents": { "entries": { "main": {} } },\n    "plugins": { "allow": ["theirs"] }\n}\n`;

let box: Sandbox;
let gateway: net.Server;
let openPort: number;
beforeEach(async () => {
    box = sandbox();
    gateway = net.createServer((socket) => socket.destroy());
    openPort = await listenInRange(gateway);
    // Never the usual port: a real gateway may be running on this computer.
    const closed = net.createServer();
    box.env.OPENCLAW_GATEWAY_PORT = String(await listenInRange(closed));
    closed.close();
});
afterEach(() => {
    gateway.close();
    box.cleanup();
});

const dir = () => path.join(box.home, '.openclaw');
const config = () => path.join(dir(), 'openclaw.json');
const installOpenClaw = () => nodeProgram(path.join(box.bin, 'openclaw'), OPENCLAW);
const installer = (options: InstallerOptions = {}) =>
    createOpenClawInstaller(
        { env: box.env, homeDir: box.home, openclawPackageDir: PLUGIN, ...options },
        { pollMs: 10 },
    );
const calls = () => fs.readFileSync(path.join(box.home, 'calls.log'), 'utf8');
const setUp = () => {
    installOpenClaw();
    write(config(), ORIGINAL);
};
const asBefore = () => {
    assert.equal(fs.readFileSync(config(), 'utf8'), ORIGINAL);
    assert.equal(fs.existsSync(path.join(dir(), 'extensions', 'or3-runs')), false);
};

describe('adding OR3 to OpenClaw', () => {
    it('plans without changing anything, then adds the shipped plugin and keeps the person’s list', async () => {
        setUp();
        const before = picture(box.home);
        const openclaw = installer();
        const plan = await openclaw.plan(new AbortController().signal);
        assert.equal(plan?.kind, 'add_plugin');
        assert.equal(plan?.note, 'OR3 backs up OpenClaw’s settings first.');
        assert.deepEqual(picture(box.home), before);

        assert.equal((await run(openclaw)).phase, 'ready');
        const after = JSON.parse(fs.readFileSync(config(), 'utf8'));
        assert.deepEqual(after.plugins.allow, ['theirs', 'or3-runs']);
        assert.equal(after.channels.or3.enabled, true);
        assert.ok(calls().includes(`plugins install ${PLUGIN} --force --accept-capabilities`));
        assert.doesNotMatch(calls(), /gateway/);
        assert.equal(await openclaw.plan(new AbortController().signal), undefined);
    });

    for (const legacy of ['single-agent', 'multi-agent']) {
        it(`updates the ${legacy} 0.1.0 plugin once without repeating setup`, async () => {
            setUp();
            const openclaw = installer();
            await run(openclaw);
            const file = path.join(dir(), 'extensions', 'or3-runs', 'package.json');
            const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
            const files = legacy === 'single-agent' ? pkg.files.filter((f: string) => f !== 'src/agents.js') : pkg.files;
            write(file, JSON.stringify({ ...pkg, version: '0.1.0', files }));
            assert.equal(openclaw.pluginUpdateAvailable(), true);
            assert.equal((await run(openclaw)).plan.kind, 'update');
            assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, pkg.version);
            assert.equal(openclaw.pluginUpdateAvailable(), false);
            assert.equal(await openclaw.plan(new AbortController().signal), undefined);
            assert.doesNotMatch(calls(), /dashboard|models list|setup --baseline/);
        });
    }

    it('rolls back when OpenClaw reports success but leaves the old version in place', async () => {
        setUp();
        const openclaw = installer();
        await run(openclaw);
        write(path.join(dir(), 'extensions', 'or3-runs', 'package.json'), '{"name":"@or3/openclaw","version":"0.1.0"}');
        const before = picture(dir());
        write(path.join(box.home, 'no-replace'), '');
        assert.match(await failure(run(openclaw)), /didn’t install the new OR3 plugin/);
        assert.deepEqual(picture(dir()), before);
        assert.equal(openclaw.pluginUpdateAvailable(), true);
    });

    it('does not replace newer, unrelated or linked plugins', async () => {
        setUp();
        const openclaw = installer();
        await run(openclaw);
        const extension = path.join(dir(), 'extensions', 'or3-runs');
        const file = path.join(extension, 'package.json');
        write(file, JSON.stringify({ name: '@or3/openclaw', version: '1.0.0' }));
        assert.equal(await openclaw.plan(new AbortController().signal), undefined);
        write(file, JSON.stringify({ name: 'custom', version: '0.1.0' }));
        assert.equal(await openclaw.plan(new AbortController().signal), undefined);
        write(file, JSON.stringify({ name: '@or3/openclaw', version: '0.1.0' }));
        fs.renameSync(extension, extension + '-source');
        fs.symlinkSync(extension + '-source', extension);
        assert.equal(await openclaw.plan(new AbortController().signal), undefined);
    });

    it('restarts the gateway only when the plan said so', async () => {
        setUp();
        box.env.OPENCLAW_GATEWAY_PORT = String(openPort);
        const peer = http.createServer((_req, res) => res.end('{"pending":0}'));
        const port = await listenInRange(peer);
        write(path.join(dir(), 'or3-channel', 'peer.json'), JSON.stringify({
            url: 'http://127.0.0.1:' + port, secret: 'x'.repeat(32),
        }));
        const done = await run(installer()).finally(() => peer.close());
        assert.match(done.plan.note!, /restarts/);
        assert.match(calls(), /^gateway restart$/m);
    });

    it('never reports ready after an unsuccessful restart with no responding channel', async () => {
        setUp();
        box.env.OPENCLAW_GATEWAY_PORT = String(openPort);
        write(path.join(box.home, 'fail-gateway-restart'), '');
        const phases: string[] = [];
        assert.match(await failure(run(installer(), { onReport: r => phases.push(r.phase) })), /Restart OpenClaw/);
        assert.ok(!phases.includes('ready'));
    });

    it('recognizes a disabled channel even when the plugin is installed', async () => {
        setUp();
        await run(installer());
        const existing = JSON.parse(fs.readFileSync(config(), 'utf8'));
        existing.channels.or3.enabled = false;
        write(config(), JSON.stringify(existing));
        assert.equal(hasOpenClawChannel({probe: nodeFsProbe}, {dir: dir()}), false);
        assert.equal((await installer().plan(new AbortController().signal))?.kind, 'add_plugin');
    });

    it('puts everything back when a step fails or OpenClaw can’t load it', async () => {
        for (const flag of ['fail-plugins-install', 'fail-plugins-enable', 'fail-config-set', 'broken']) {
            setUp();
            write(path.join(box.home, flag), '');
            await failure(run(installer()));
            asBefore();
            fs.rmSync(path.join(box.home, flag));
        }
    });

    it('can be cancelled at every step', async () => {
        setUp();
        for (let stop = 1; ; stop++) {
            const controller = new AbortController();
            let seen = 0;
            let final = false;
            const job = run(installer(), {
                signal: controller.signal,
                onReport: (report) => {
                    if (report.canCancel === false) final = true;
                    else if (!final && ++seen === stop) controller.abort();
                },
            });
            const phase = await job.then((done) => done.phase, (error) => error.name);
            if (phase === 'ready') break;
            assert.equal(phase, 'AbortError');
            asBefore();
        }
    });

    const extensions = () => fs.mkdirSync(path.join(dir(), 'extensions'));
    const backups = () => {
        const folder = process.platform === 'darwin'
            ? path.join(box.home, 'Library', 'Application Support', 'OR3', 'agents', 'openclaw', 'backups')
            : path.join(box.home, '.local', 'share', 'or3', 'agents', 'openclaw', 'backups');
        return fs.existsSync(folder) ? fs.readdirSync(folder).map((name) => path.join(folder, name)) : [];
    };

    it('keeps a private copy of the settings from before', async () => {
        setUp();
        await run(installer());
        const [backup, ...more] = backups();
        assert.deepEqual(more, []);
        assert.equal(fs.readFileSync(backup!, 'utf8'), ORIGINAL);
        assert.equal(fs.statSync(backup!).mode & 0o077, 0);
    });

    it('leaves a settings file linked from elsewhere as a link, after a failure and after removal', async () => {
        installOpenClaw();
        const kept = path.join(box.home, 'dotfiles', 'openclaw.json');
        write(kept, ORIGINAL, 0o600);
        fs.chmodSync(kept, 0o640);
        fs.mkdirSync(dir());
        fs.symlinkSync(kept, config());
        extensions();
        const before = picture(box.home).filter((line) => /^(dotfiles|\.openclaw)/.test(line));
        const now = () => picture(box.home).filter((line) => /^(dotfiles|\.openclaw)/.test(line));

        write(path.join(box.home, 'broken'), '');
        await failure(run(installer()));
        assert.deepEqual(now(), before);

        fs.rmSync(path.join(box.home, 'broken'));
        const openclaw = installer();
        await run(openclaw);
        await openclaw.remove();
        assert.deepEqual(now(), before);
    });

    it('brings an older OR3 plugin back as it was when updating it fails', async () => {
        setUp();
        write(path.join(dir(), 'extensions', 'or3-runs', 'package.json'), '{"name":"@or3/openclaw","version":"0.0.1"}');
        write(path.join(dir(), 'extensions', 'or3-runs', 'old.js'), 'old');
        const before = picture(dir());
        write(path.join(box.home, 'broken'), '');
        await failure(run(installer()));
        assert.deepEqual(picture(dir()), before);
        assert.doesNotMatch(calls(), /uninstall/);
    });

    it('says the disk is full and changes nothing when the backup can’t be written', async () => {
        setUp();
        const before = picture(dir());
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
        assert.deepEqual(picture(dir()), before);
        assert.doesNotMatch(calls(), /plugins install/);
    });

    it('puts everything back when OpenClaw itself runs out of space', async () => {
        setUp();
        extensions();
        const before = picture(dir());
        nodeProgram(
            path.join(box.bin, 'openclaw'),
            OPENCLAW.replace("console.error('that did not work')", "console.error('ENOSPC: no space left on device')"),
        );
        write(path.join(box.home, 'fail-config-set'), '');
        assert.match(await failure(run(installer())), /free space/);
        assert.deepEqual(picture(dir()), before);
    });

    it('says so when it may not write', { skip: process.getuid?.() === 0 }, async () => {
        setUp();
        extensions();
        // OpenClaw can't change its own settings.
        fs.chmodSync(config(), 0o400);
        const before = picture(dir());
        assert.match(await failure(run(installer())), /allowed to write/);
        assert.deepEqual(picture(dir()), before);

        // OR3 can't write its backup.
        fs.chmodSync(config(), 0o600);
        const own = path.join(box.home, process.platform === 'darwin' ? 'Library/Application Support' : '.local/share');
        fs.rmSync(own, { recursive: true });
        fs.mkdirSync(own, { mode: 0o500 });
        const unchanged = picture(dir());
        assert.match(await failure(run(installer())), /allowed to write/);
        assert.deepEqual(picture(dir()), unchanged);
    });

    it('undoes an install a crash cut short', async () => {
        setUp();
        const openclaw = installer();
        // What a crash would leave behind: a copy of the home folder taken half way through.
        const crashed = path.join(box.root, 'crashed');
        await run(openclaw, {
            onReport: (report) => {
                if (report.progress === 0.8) fs.cpSync(box.home, crashed, { recursive: true });
            },
        });
        fs.rmSync(box.home, { recursive: true });
        fs.cpSync(crashed, box.home, { recursive: true });
        await installer().recover();
        asBefore();
    });

    it('refuses without the shipped plugin, an unsupported version or unfinished setup', async () => {
        installOpenClaw();
        assert.match(await failure(run(installer())), /Finish setting up OpenClaw/);
        write(config(), ORIGINAL);
        assert.match(await failure(run(installer({ openclawPackageDir: box.root }))), /missing or damaged/);
        nodeProgram(path.join(box.bin, 'openclaw'), `console.log('OpenClaw 2025.1.1')`);
        assert.match(await failure(run(installer())), /version doesn’t work/);
        asBefore();
    });

    it('opens the official download when there is no OpenClaw, and carries on once it is there', async () => {
        const opened: string[] = [];
        const openclaw = installer({
            openLink: async (url) => {
                opened.push(url);
                setTimeout(setUp, 50);
            },
        });
        const done = await run(openclaw);
        assert.equal(done.plan.kind, 'hand_over');
        assert.equal(done.phase, 'ready');
        assert.deepEqual(opened, [OPENCLAW_DOWNLOAD_PAGE]);
        assert.ok(fs.existsSync(path.join(dir(), 'extensions', 'or3-runs')));
    });

    it('finds an OpenClaw that appears in a folder that wasn’t there before', async () => {
        const later = path.join(box.home, '.npm-global', 'bin');
        const openclaw = installer({
            openLink: async () => {
                setTimeout(() => {
                    nodeProgram(path.join(later, 'openclaw'), OPENCLAW);
                    write(config(), ORIGINAL);
                }, 50);
            },
            // As the app does: look for new program folders.
            onChanged: () => {
                if (fs.existsSync(later) && !box.env.PATH!.includes(later)) box.env.PATH = `${later}:${box.env.PATH}`;
            },
        });
        assert.equal((await run(openclaw)).phase, 'ready');
    });

    it('stops waiting when cancelled, or after a long time, and changes nothing', async () => {
        const controller = new AbortController();
        const job = run(installer({ openLink: async () => void setTimeout(() => controller.abort(), 50) }), {
            signal: controller.signal,
        });
        await assert.rejects(job, { name: 'AbortError' });
        const impatient = createOpenClawInstaller(
            { env: box.env, homeDir: box.home, openclawPackageDir: PLUGIN, openLink: async () => {} },
            { pollMs: 10, handOverTimeoutMs: 30 },
        );
        assert.match(await failure(run(impatient)), /still waiting for OpenClaw/);
        assert.equal(fs.existsSync(dir()), false);
    });
});

describe('removing OR3’s plugin', () => {
    it('keeps settings changed before an update, too', async () => {
        setUp();
        await run(installer());
        const changed = JSON.parse(fs.readFileSync(config(), 'utf8'));
        write(config(), JSON.stringify({ ...changed, mine: 1 }));
        // A newer plugin in the app, as far as the installer can tell.
        write(path.join(dir(), 'extensions', 'or3-runs', 'package.json'), '{"name":"@or3/openclaw","version":"0.0.1"}');
        const openclaw = installer();
        assert.equal((await run(openclaw)).plan.kind, 'update');
        await openclaw.remove();
        const after = JSON.parse(fs.readFileSync(config(), 'utf8'));
        assert.equal(after.mine, 1);
        assert.equal(after.channels?.or3, undefined);
        assert.equal(fs.existsSync(path.join(dir(), 'extensions', 'or3-runs')), false);
    });

    it('leaves OpenClaw byte for byte as it was', async () => {
        setUp();
        fs.mkdirSync(path.join(dir(), 'extensions'));
        const before = picture(dir());
        const openclaw = installer();
        await run(openclaw);
        await openclaw.remove();
        assert.deepEqual(picture(dir()), before);
    });

    it('keeps settings changed since, and only takes out the plugin', async () => {
        setUp();
        const openclaw = installer();
        await run(openclaw);
        const changed = JSON.parse(fs.readFileSync(config(), 'utf8'));
        write(config(), JSON.stringify({ ...changed, mine: 1 }));
        await openclaw.remove();
        const after = JSON.parse(fs.readFileSync(config(), 'utf8'));
        assert.equal(after.mine, 1);
        assert.equal(after.channels?.or3, undefined);
        assert.deepEqual(after.plugins.allow, ['theirs']);
    });

    for (const broken of [true, false]) it(`keeps a change made while OpenClaw was being ${broken ? 'checked, when that fails' : 'checked, through removal'}`, async () => {
        setUp();
        write(path.join(box.home, 'edited-meanwhile'), '');
        if (broken) write(path.join(box.home, 'broken'), '');
        const openclaw = installer();
        if (broken) await failure(run(openclaw));
        else {
            await run(openclaw);
            assert.equal(JSON.parse(fs.readFileSync(config(), 'utf8')).mine, 1);
            await openclaw.remove();
        }
        const after = JSON.parse(fs.readFileSync(config(), 'utf8'));
        assert.equal(after.mine, 1);
        assert.equal(after.channels?.or3, undefined);
        assert.deepEqual(after.plugins.allow, ['theirs']);
    });

    it('leaves a plugin the person added themselves', async () => {
        setUp();
        write(path.join(dir(), 'extensions', 'or3-runs', 'package.json'), '{"name":"@or3/openclaw","version":"0.0.1"}');
        const openclaw = installer();
        assert.equal((await run(openclaw)).plan.kind, 'update');
        await openclaw.remove();
        assert.ok(fs.existsSync(path.join(dir(), 'extensions', 'or3-runs')));
    });
});

describe('OpenClaw on older Macs', () => {
    const runtime = { openClawRuntimeLock: 'signed-mac-lock' };

    it('chooses automatic installation without a browser download, and leaves existing profiles alone', async () => {
        const s = new AbortController().signal;
        const before = picture(box.home);
        const plan = await installer(runtime).plan(s);
        assert.equal(plan?.kind, 'install');
        assert.match(plan!.note!, /browser gets admin access/);
        assert.deepEqual(picture(box.home), before);
        setUp();
        assert.equal((await run(installer(runtime))).plan.kind, 'add_plugin');
        assert.doesNotMatch(calls(), /gateway|setup|dashboard/);
    });

    it('repairs incomplete dependencies and restores the original directory if publishing fails', () => {
        const live = path.join(box.home, 'runtime');
        const work = path.join(box.home, 'staged');
        write(path.join(live, 'partial'), '');
        assert.throws(() => publishRuntime(work, live), { code: 'ENOENT' });
        assert.ok(fs.existsSync(path.join(live, 'partial')));
        write(path.join(work, 'cli'), '');
        publishRuntime(work, live);
        assert.deepEqual(fs.readdirSync(live), ['cli']);
        assert.ok(!fs.existsSync(work + '.previous'));
    });

    it('does not start a second gateway or open setup when the port is occupied without a live channel', async () => {
        setUp();
        await run(installer());
        const pending = path.join(managedAgentsDir(box.home), 'openclaw', 'setup-pending');
        write(pending, '');
        box.env.OPENCLAW_GATEWAY_PORT = String(openPort);
        const service = createOpenClawInstaller({ ...runtime, env: box.env, openclawPackageDir: PLUGIN }, {
            pollMs: 10, handOverTimeoutMs: 150,
            async openSetup() { assert.fail('Setup opened for another process'); },
        });
        try {
            assert.match(await failure(run(service)), /couldn’t reach OpenClaw/);
            assert.doesNotMatch(calls(), /gateway run|dashboard|models list/);
            assert.ok(fs.existsSync(pending));
        } finally {
            await service.close();
        }
    });

    const runtimeCli = OPENCLAW.replace("else if (group === 'gateway') process.exit(0);", `
        else if (group === 'setup') {
            fs.mkdirSync(dir, { recursive: true });
            save({gateway:{ mode:'local' }});
        } else if (group === 'gateway') {
            fs.mkdirSync(path.join(dir,'or3-channel'),{recursive:true});
            const port = Number(process.env.OPENCLAW_GATEWAY_PORT);
            const server = require('node:http').createServer((req, res) => {
                res.setHeader('connection', 'close');
                if (flag('reload')) {
                    fs.unlinkSync(path.join(process.env.HOME, 'reload'));
                    server.close();
                    setTimeout(() => server.listen(port, '127.0.0.1'), 150);
                    res.writeHead(503);
                }
                res.end('{"pending":0}');
            });
            server.listen(port, '127.0.0.1');
            fs.writeFileSync(path.join(dir,'or3-channel','peer.json'),JSON.stringify({
                url:'http://127.0.0.1:' + port, secret:'x'.repeat(32)
            }), {mode:0o600});
        } else if (group === 'models' && action === 'list') {
            if (flag('transient')) {
                fs.unlinkSync(path.join(process.env.HOME, 'transient'));
                process.exit(1);
            }
            console.log(JSON.stringify({models:[
                {available:true, tags:[]}, {available:false, tags:['configured']},
                ...(read().auth || flag('signed-in') ? [{available:true, tags:['default','configured']}] : [])
            ]}));
        } else if (group === 'dashboard') {
            console.log(JSON.stringify({ok:true,tokenIncluded:false,browserUrl:
                'http://127.0.0.1:' + process.env.OPENCLAW_GATEWAY_PORT + '/#test'}));
        }
    `);

    it('recovers an installed app or CLI after quit without re-running setup, even for concurrent agents', async () => {
        setUp();
        await run(installer());
        const root = path.join(managedAgentsDir(box.home), 'openclaw');
        const program = path.join(box.home, 'Applications/OpenClaw.app/Contents/Resources/runtime/lib/node_modules/openclaw/openclaw.mjs');
        nodeProgram(program, "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);\n" + runtimeCli);
        fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
        fs.symlinkSync(program, path.join(root, 'bin/openclaw'));
        box.env.PATH = path.join(root, 'bin') + ':' + box.env.PATH;
        const before = fs.readFileSync(config(), 'utf8');
        const service = installer({ installOpenClawApp: true });
        try {
            await Promise.all([service.ensureGateway('default'), service.ensureGateway('default/other')]);
            await service.ensureGateway('default');
            assert.equal(calls().match(/gateway run --bind loopback/g)?.length, 1);
            await service.close();
            nodeProgram(path.join(box.bin, 'openclaw'), runtimeCli);
            box.env.PATH = box.bin + ':' + box.env.PATH;
            await service.ensureGateway('default');
            assert.equal(calls().match(/gateway run --bind loopback/g)?.length, 2);
            assert.doesNotMatch(calls(), /dashboard|gateway install|gateway restart|setup --baseline/);
            assert.equal(fs.readFileSync(config(), 'utf8'), before);
        } finally {
            await service.close();
        }
    });

    it('recovers a named profile without inheriting the default gateway or config', async () => {
        setUp();
        await run(installer());
        const work = path.join(box.home, '.openclaw-work');
        fs.renameSync(dir(), work);
        const file = path.join(work, 'openclaw.json');
        const port = Number(box.env.OPENCLAW_GATEWAY_PORT);
        write(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), gateway: { mode: 'local', port } }));
        box.env.OPENCLAW_GATEWAY_PORT = String(openPort);
        box.env.OPENCLAW_CONFIG_PATH = config();
        nodeProgram(path.join(box.bin, 'openclaw'), `
            const env = process.env;
            if (process.argv.splice(2, 2).join(' ') !== '--profile work' ||
                env.OPENCLAW_CONFIG_PATH || env.OPENCLAW_GATEWAY_PORT) process.exit(1);
            env.OPENCLAW_GATEWAY_PORT = '${port}';
        ` + runtimeCli.replace("'.openclaw'", "'.openclaw-work'"));
        const service = createOpenClawInstaller({ env: box.env, homeDir: box.home }, {
            profileId: 'work', pollMs: 10, handOverTimeoutMs: 2000,
        });
        try {
            await service.ensureGateway('work/assistant');
            assert.equal(calls().match(/gateway run --bind loopback/g)?.length, 1);
            assert.equal(fs.existsSync(config()), false);
        } finally {
            await service.close();
        }
    });

    it('leaves remote gateways, disabled channels and unrelated profiles alone', async () => {
        setUp();
        await run(installer());
        const service = installer({ installOpenClawApp: true });
        const local = JSON.parse(fs.readFileSync(config(), 'utf8'));
        await service.ensureGateway('work/other');
        write(config(), JSON.stringify({ ...local, gateway: { mode: 'remote' } }));
        await service.ensureGateway('default');
        write(config(), JSON.stringify({ ...local, channels: { or3: { enabled: false } } }));
        await service.ensureGateway('default');
        assert.doesNotMatch(calls(), /gateway run/);
    });

    it('checks a pre-existing profile, rides out a reload and detects sign-in without a settings write', async () => {
        const root = path.join(managedAgentsDir(box.home), 'openclaw');
        const lock = path.join(box.root, 'runtime-lock.json');
        write(lock, JSON.stringify({ packages: { '': { dependencies: { openclaw: '2026.12.22' } } } }));
        nodeProgram(path.join(root, 'runtime/node_modules/openclaw/openclaw.mjs'),
            "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);\n" + runtimeCli);
        write(path.join(root, 'runtime/node_modules/npm/bin/npm-cli.js'), '');
        box.env.PATH = path.join(root, 'bin') + ':' + box.env.PATH;
        write(config(), ORIGINAL);
        let opens = 0;
        const service = createOpenClawInstaller({ env: box.env, openClawRuntimeLock: lock, openclawPackageDir: PLUGIN }, {
            pollMs: 20, handOverTimeoutMs: 4000,
            async openSetup() {
                opens++;
                write(path.join(box.home, 'reload'), '');
                write(path.join(box.home, 'signed-in'), '');
            },
        });
        try {
            const result = await run(service);
            assert.equal(result.phase, 'ready');
            assert.equal(result.reports.filter(r => r.phase === 'ready').length, 1);
            assert.equal(opens, 1);
            assert.equal(fs.existsSync(path.join(box.home, 'reload')), false);
            await service.close();
            await service.ensureGateway('work');
            await service.ensureGateway('work/assistant');
            assert.equal(calls().split('gateway run').length, 2);
            await service.ensureGateway('default/assistant');
            assert.equal(calls().split('gateway run').length, 3);
        } finally {
            await service.close();
        }
    });

    it('starts a local gateway, resumes browser setup, and waits for model selection', async () => {
        nodeProgram(path.join(box.bin, 'openclaw'), runtimeCli);
        let opens = 0;
        const dashboards: string[] = [];
        const controller = new AbortController();
        const service = createOpenClawInstaller({ ...runtime, env: box.env, openclawPackageDir: PLUGIN }, {
            pollMs: 10, handOverTimeoutMs: 4000,
            async openSetup(_ctx, url) {
                if (url.pathname === '/') {
                    dashboards.push(url.search + url.hash);
                    return;
                }
                assert.equal(url.pathname, '/settings/model-providers');
                assert.equal(url.hash, '#test');
                assert.equal(url.searchParams.get('connect'), '1');
                if (++opens === 1) return controller.abort();
                const c = JSON.parse(fs.readFileSync(config(), 'utf8'));
                c.auth = { profiles: { test: { provider: 'openai', mode: 'oauth' } } };
                write(config(), JSON.stringify(c));
            },
        });
        try {
            await assert.rejects(run(service, { signal: controller.signal }), { name: 'AbortError' });
            const result = await run(service);
            assert.equal(result.phase, 'ready');
            assert.equal(opens, 2);
            assert.equal(calls().split('models list --json').length, 4);
            // A transient failure after sign-in should not open the provider picker again.
            write(path.join(box.home, 'transient'), '');
            write(path.join(managedAgentsDir(box.home), 'openclaw', 'setup-pending'), '');
            assert.equal((await run(service)).phase, 'ready');
            assert.equal(opens, 2);
            assert.equal(calls().split('plugins enable or3-runs').length, 2);
            assert.equal(calls().split('setup --baseline').length, 2);
            assert.doesNotMatch(calls(), /gateway install|gateway restart/);
            assert.equal(await service.plan(new AbortController().signal), undefined);
            await service.openDashboard(new AbortController().signal, () => {});
            assert.deepEqual(dashboards, ['#test']);
            assert.equal(opens, 2);
        } finally {
            await service.close();
        }
    });
});
