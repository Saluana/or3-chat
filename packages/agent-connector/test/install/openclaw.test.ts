/** The installer is exercised with a stand-in for the `openclaw` command and the shipped plugin. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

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
if (group === '--version') console.log('OpenClaw 2026.12.1');
else if (group === 'gateway') process.exit(0);
else if (group === 'plugins') {
    if (action === 'install' && name === '--help') console.log('--force --accept-capabilities');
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

    it('restarts the gateway only when the plan said so', async () => {
        setUp();
        box.env.OPENCLAW_GATEWAY_PORT = String(openPort);
        const done = await run(installer());
        assert.match(done.plan.note!, /gateway restarts/);
        assert.match(calls(), /^gateway restart$/m);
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
});

describe('removing OR3’s plugin', () => {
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

    it('leaves a plugin the person added themselves', async () => {
        setUp();
        write(path.join(dir(), 'extensions', 'or3-runs', 'package.json'), '{"version":"0.0.1"}');
        const openclaw = installer();
        assert.equal((await run(openclaw)).plan.kind, 'update');
        await openclaw.remove();
        assert.ok(fs.existsSync(path.join(dir(), 'extensions', 'or3-runs')));
    });
});
