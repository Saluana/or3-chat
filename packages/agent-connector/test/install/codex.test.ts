/**
 * The real npm installs small stand-in packages from a registry on this computer, so checksums,
 * half downloads and lost connections behave as they would for real.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import { agentSearchPath } from '../../src/catalog/agent-path.ts';
import { detectLocalAgents } from '../../src/catalog/detector.ts';
import { CODEX_ACP_PACKAGE } from '../../src/catalog/reviewed-catalog.ts';
import { CODEX_SOURCE, createCodexInstaller } from '../../src/install/codex.ts';
import type { CodexSource } from '../../src/install/codex.ts';
import type { InstallerOptions } from '../../src/install/shared.ts';
import { failure, FAKE_ACP, listenInRange, nodeProgram, picture, run, sandbox, write, type Sandbox } from './helpers.ts';

const ADAPTER = 'node_modules/@agentclientprotocol/codex-acp';
const platform = `@openai/codex-${process.platform}-${process.arch}`;

let fixtures: Sandbox;
let server: http.Server;
let registry: string;
const tarballs = new Map<string, Buffer>();
/** What the registry does to the next requests. */
let fault: 'none' | 'wrong' | 'half' | 'hang' = 'none';

/** Pack a stand-in package and describe it the way a lockfile does. */
function pack(name: string, version: string, files: Record<string, string>, extra: Record<string, unknown> = {}) {
    const folder = path.join(fixtures.root, 'pack', `${name.replace('/', '_')}-${version}`);
    write(path.join(folder, 'package', 'package.json'), JSON.stringify({ name, version, type: 'module', ...extra }));
    for (const [file, content] of Object.entries(files)) write(path.join(folder, 'package', file), content, 0o755);
    const archive = `${folder}.tgz`;
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', folder, 'package']);
    const bytes = fs.readFileSync(archive);
    const url = `/${name}/-/${name.split('/').pop()}-${version}.tgz`;
    tarballs.set(url, bytes);
    return {
        version,
        resolved: `https://registry.npmjs.org${url}`,
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        ...extra,
    };
}

function sourceFor(version: string, adapterScript = FAKE_ACP): CodexSource {
    const dependencies = { '@openai/codex': '^0.179.0' };
    const platformPackage = {
        optional: true,
        os: [process.platform],
        cpu: [process.arch],
    };
    const lockfile = {
        name: 'or3-codex-agent',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
            '': {
                name: 'or3-codex-agent',
                version: '1.0.0',
                dependencies: { '@agentclientprotocol/codex-acp': version },
            },
            [ADAPTER]: {
                ...pack('@agentclientprotocol/codex-acp', version, { 'dist/index.js': adapterScript }, { dependencies }),
            },
            'node_modules/@openai/codex': pack(
                '@openai/codex',
                '0.179.0',
                { 'bin/codex.js': `console.log('codex-cli 0.179.0')` },
                { optionalDependencies: { [platform]: 'npm:@openai/codex@0.179.0-test' } },
            ),
            [`node_modules/${platform}`]: {
                name: '@openai/codex',
                ...pack('@openai/codex', '0.179.0-test', { 'vendor/codex': 'binary' }, platformPackage),
            },
        },
    };
    return {
        packageJson: { name: 'or3-codex-agent', version: '1.0.0', dependencies: { '@agentclientprotocol/codex-acp': version } },
        lockfile,
        sizes: { full: { downloadBytes: 2000, diskBytes: 4000 }, adapter: { downloadBytes: 1000, diskBytes: 2000 } },
        registry,
    };
}

let box: Sandbox;
const agents = () =>
    process.platform === 'darwin'
        ? path.join(box.home, 'Library', 'Application Support', 'OR3', 'agents')
        : path.join(box.home, '.local', 'share', 'or3', 'agents');
const installer = (source: CodexSource, options: InstallerOptions = {}) =>
    createCodexInstaller({ env: box.env, homeDir: box.home, ...options }, source);
const launcher = () => path.join(agents(), 'bin', 'codex-acp');
const nothingInstalled = () => {
    assert.equal(fs.existsSync(launcher()), false, 'no start script');
    const codex = path.join(agents(), 'codex');
    assert.deepEqual(fs.existsSync(codex) ? fs.readdirSync(codex) : [], []);
};
const card = () => {
    const env = { ...box.env, PATH: agentSearchPath({ env: box.env }) };
    return detectLocalAgents({ env, homeDir: box.home, includeSimulated: false }).find((c) => c.agentKey === 'codex')!;
};

before(async () => {
    fixtures = sandbox();
    server = http.createServer((request, response) => {
        const bytes = tarballs.get(decodeURIComponent(request.url ?? ''));
        if (!bytes) return void response.writeHead(404).end();
        if (fault === 'hang') return;
        response.writeHead(200, { 'content-length': bytes.length });
        if (fault === 'half') {
            response.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
            return void setTimeout(() => response.destroy(), 20);
        }
        response.end(fault === 'wrong' ? Buffer.alloc(bytes.length, 7) : bytes);
    });
    registry = `http://127.0.0.1:${await listenInRange(server)}/`;
});
after(() => {
    server.closeAllConnections();
    server.close();
    fixtures.cleanup();
});
beforeEach(() => {
    box = sandbox();
    fault = 'none';
    // The person's own npm settings must not be used.
    write(path.join(box.home, '.npmrc'), 'registry=http://127.0.0.1:1/\n');
});
afterEach(() => box.cleanup());

describe('the shipped Codex lock', () => {
    it('pins every package by checksum, at the reviewed adapter version', () => {
        const entries = Object.entries(CODEX_SOURCE.lockfile.packages).filter(([name]) => name);
        assert.ok(entries.length > 10);
        for (const [name, entry] of entries as Array<[string, { integrity?: string; resolved?: string }]>) {
            assert.match(entry.integrity ?? '', /^sha512-/, name);
            assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//, name);
        }
        const adapter = CODEX_SOURCE.lockfile.packages[ADAPTER] as { version?: string; integrity?: string };
        assert.equal(adapter.version, CODEX_ACP_PACKAGE.version);
        assert.equal(adapter.integrity, CODEX_ACP_PACKAGE.integrity);
    });
});

describe('installing Codex', () => {
    it('plans without changing anything, installs, and is found by the catalog', async () => {
        const codex = installer(sourceFor('2.17.0'));
        const before = picture(box.home);
        const plan = await codex.plan(new AbortController().signal);
        assert.equal(plan?.kind, 'install');
        assert.equal(plan?.downloadBytes, 2000);
        assert.deepEqual(picture(box.home), before);

        const done = await run(codex);
        assert.equal(done.phase, 'needs_sign_in');
        assert.equal(await codex.plan(new AbortController().signal), undefined);
        assert.ok(fs.existsSync(path.join(agents(), 'codex', '2.17.0', 'node_modules', platform)));
        assert.equal(card().installedVersion, '2.17.0');
        assert.equal(card().recoveryAction?.kind, 'sign_in');
        assert.equal(card().recoveryAction?.displayCommand, undefined);
        write(path.join(box.home, '.codex', 'auth.json'), '{}');
        assert.equal(card().status, 'ready');
        // The start script runs the adapter with no `node` on the path.
        const answer = execFileSync(launcher(), {
            env: { PATH: '/bin' },
            input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
        });
        assert.match(answer.toString(), /"protocolVersion":1/);
    });

    it('adds only the adapter when a recent enough Codex is there', async () => {
        nodeProgram(path.join(box.bin, 'codex'), `console.log('codex-cli 0.180.0')`);
        const done = await run(installer(sourceFor('2.17.0')));
        assert.equal(done.plan.kind, 'add_adapter');
        assert.equal(fs.existsSync(path.join(agents(), 'codex', '2.17.0', 'node_modules', platform)), false);
        assert.match(fs.readFileSync(launcher(), 'utf8'), /export CODEX_PATH=/);
        assert.equal(card().installedVersion, '2.17.0');
    });

    it('installs Codex itself when the one there is too old', async () => {
        nodeProgram(path.join(box.bin, 'codex'), `console.log('codex-cli 0.100.0')`);
        const plan = await installer(sourceFor('2.17.0')).plan(new AbortController().signal);
        assert.equal(plan?.kind, 'install');
    });

    it('leaves a working adapter of the person’s own alone, and replaces neither when it is old', async () => {
        const own = path.join(box.home, 'lib', 'codex-acp');
        const version = (value: string) =>
            write(path.join(own, 'package.json'), JSON.stringify({ name: '@agentclientprotocol/codex-acp', version: value }));
        version('2.17.0');
        nodeProgram(path.join(own, 'index.js'), '');
        fs.symlinkSync(path.join(own, 'index.js'), path.join(box.bin, 'codex-acp'));
        const codex = installer(sourceFor('2.17.0'));
        assert.equal(await codex.plan(new AbortController().signal), undefined);

        version('2.0.0');
        const done = await run(codex);
        assert.match(done.plan.note!, /stays as it is/);
        assert.equal(JSON.parse(fs.readFileSync(path.join(own, 'package.json'), 'utf8')).version, '2.0.0');
        // OR3's copy now comes first.
        assert.equal(card().installedVersion, '2.17.0');
    });
});

describe('when something goes wrong', () => {
    const cases: Array<[string, typeof fault, RegExp]> = [
        ['a download with the wrong checksum', 'wrong', /didn't match/],
        ['a half download', 'half', /connection|didn't match/],
    ];
    for (const [name, kind, sentence] of cases) {
        it(`installs nothing after ${name}, and Try again works`, async () => {
            const codex = installer(sourceFor('2.17.0'));
            fault = kind;
            assert.match(await failure(run(codex)), sentence);
            nothingInstalled();
            fault = 'none';
            assert.equal((await run(codex)).phase, 'needs_sign_in');
        });
    }

    it('says so without a connection', async () => {
        const source = { ...sourceFor('2.17.0'), registry: 'http://127.0.0.1:1/' };
        assert.match(await failure(run(installer(source))), /internet connection/);
        nothingInstalled();
    });

    it('checks for space before downloading, and reads a full disk', async () => {
        assert.match(await failure(run(installer(sourceFor('2.17.0'), { freeBytes: () => 1000 }))), /free space/);
        nothingInstalled();
        const npm = path.join(box.root, 'npm.js');
        write(npm, `console.error('npm error code ENOSPC'); process.exit(1)`);
        assert.match(await failure(run(installer(sourceFor('2.17.0'), { npmCliPath: npm }))), /free space/);
        nothingInstalled();
    });

    it('says the disk is full when writing fails, and leaves nothing behind', async () => {
        const writeFile = fs.writeFileSync;
        const codex = installer(sourceFor('2.17.0'));
        const full = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFile>) => {
            if (typeof args[0] === 'number') throw Object.assign(new Error('write failed'), { code: 'ENOSPC' });
            writeFile(...args);
        });
        try {
            assert.match(await failure(run(codex)), /free space/);
        } finally {
            full.mock.restore();
        }
        nothingInstalled();
        assert.equal((await run(codex)).phase, 'needs_sign_in');
    });

    it('says so when it may not write', { skip: process.getuid?.() === 0 }, async () => {
        fs.mkdirSync(path.dirname(agents()), { recursive: true });
        fs.chmodSync(path.dirname(agents()), 0o500);
        assert.match(await failure(run(installer(sourceFor('2.17.0')))), /allowed to write/);
        assert.equal(fs.existsSync(agents()), false);
    });

    it('keeps the old copy when the new one does not start, or is cancelled at any step', async () => {
        await run(installer(sourceFor('2.17.0')));
        const installed = () => picture(agents());
        const before = installed();

        const broken = installer(sourceFor('2.18.0', 'process.exit(3)'));
        assert.match(await failure(run(broken)), /didn't start/);
        assert.deepEqual(installed(), before);

        const next = installer(sourceFor('2.18.0'));
        const steps = (await next.plan(new AbortController().signal))!;
        assert.equal(steps.kind, 'update');
        // Abort at the first report, then the second, and so on until it can no longer be cancelled.
        for (let stop = 1; ; stop++) {
            const controller = new AbortController();
            let seen = 0;
            let final = false;
            const job = run(next, {
                signal: controller.signal,
                onReport: (report) => {
                    if (report.canCancel === false) final = true;
                    else if (!final && ++seen === stop) controller.abort();
                },
            });
            if (stop > seen && (await job.then(() => true, () => false))) break;
            await assert.rejects(job, { name: 'AbortError' });
            assert.deepEqual(installed(), before, `cancelled at report ${stop}`);
        }
    });

    it('stops a download that hangs when cancelled', async () => {
        fault = 'hang';
        const controller = new AbortController();
        const job = run(installer(sourceFor('2.17.0')), { signal: controller.signal });
        setTimeout(() => controller.abort(), 700);
        const started = Date.now();
        await assert.rejects(job, { name: 'AbortError' });
        assert.ok(Date.now() - started < 8000);
        nothingInstalled();
    });

    it('keeps one copy back until the new one worked, and can go back', async () => {
        const state = () => JSON.parse(fs.readFileSync(path.join(agents(), 'codex', 'state.json'), 'utf8'));
        await run(installer(sourceFor('2.17.0')));
        const next = installer(sourceFor('2.18.0'));
        await run(next);
        assert.equal(state().previous.version, '2.17.0');
        assert.equal(await next.rollback(), true);
        assert.equal(card().installedVersion, '2.17.0');
        assert.equal(await next.rollback(), false);

        await run(next);
        await next.confirmWorking();
        assert.equal(state().previous, undefined);
        assert.deepEqual(fs.readdirSync(path.join(agents(), 'codex')).sort(), ['2.18.0', 'state.json']);
    });

    it('cleans up after a crash', async () => {
        const codex = installer(sourceFor('2.17.0'));
        await run(codex);
        const root = path.join(agents(), 'codex');
        write(path.join(root, '.staging-dead', 'node_modules', 'half'), 'half');
        write(path.join(root, '2.18.0', 'never-switched'), 'x');
        fs.rmSync(launcher());
        await codex.recover();
        assert.deepEqual(fs.readdirSync(root).sort(), ['2.17.0', 'state.json']);
        assert.ok(fs.existsSync(launcher()));
    });
});

describe('removing Codex', () => {
    it('refuses while it is running', async () => {
        let running = false;
        const codex = installer(sourceFor('2.17.0'), { isAgentRunning: () => running });
        await run(codex);
        running = true;
        assert.match(await failure(codex.remove()), /Disconnect Codex first/);
        assert.ok(fs.existsSync(launcher()));
    });

    it('leaves the home folder exactly as it was, file by file', async () => {
        write(path.join(box.home, 'work', 'notes.txt'), 'mine');
        nodeProgram(path.join(box.bin, 'other'), '');
        const before = picture(box.home);
        const codex = installer(sourceFor('2.17.0'));
        await run(codex);
        await codex.remove();
        assert.deepEqual(picture(box.home), before);
    });

    it('keeps a Codex folder that has something in it', async () => {
        const codex = installer(sourceFor('2.17.0'));
        await run(codex);
        write(path.join(box.home, '.codex', 'auth.json'), '{}');
        await codex.remove();
        assert.ok(fs.existsSync(path.join(box.home, '.codex', 'auth.json')));
    });
});
