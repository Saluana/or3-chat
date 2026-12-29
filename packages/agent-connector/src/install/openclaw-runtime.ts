/** Older Macs run OpenClaw with the Node that ships in OR3. Nothing is installed globally. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InstallError, type InstallReport } from '../../../agent-link/src/contract/index.ts';
import { directorySize, removeTree, writeFileAtomic } from './files.ts';
import { installLockedPackages } from './npm.ts';
import { runProgram } from './process.ts';
import { childEnv, requireFreeSpace, SENTENCES, type Context } from './shared.ts';

const version = '2026.12.22';
const entry = 'node_modules/openclaw/openclaw.mjs';
type Report = (r: InstallReport) => void;

/** Replace only OR3's private dependencies after the staged CLI passes its checks. */
export function publishRuntime(work: string, live: string) {
    const previous = work + '.previous';
    const replacing = fs.existsSync(live);
    if (replacing) fs.renameSync(live, previous);
    try {
        fs.renameSync(work, live);
    } catch (error) {
        if (replacing) fs.renameSync(previous, live);
        throw error;
    }
    if (replacing) removeTree(previous);
}

export async function installRuntime(context: Context, report: Report, signal: AbortSignal) {
    const root = path.join(context.agentsDir, 'openclaw');
    const live = path.join(root, 'runtime');
    const bin = path.join(root, 'bin');
    const program = path.join(bin, 'openclaw');
    const npmLock = context.options.openClawRuntimeLock;
    if (!npmLock || !fs.existsSync(npmLock)) throw new InstallError('Reinstall OR3 to restore the OpenClaw installer.');
    const lockfile = JSON.parse(fs.readFileSync(npmLock, 'utf8')) as {
        packages: { '': { dependencies: { openclaw: string } } };
    };
    const packageJson = lockfile.packages[''];
    if (packageJson.dependencies.openclaw !== version) throw new InstallError(SENTENCES.checksum);
    fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(path.join(live, entry))) {
        requireFreeSpace(context, 1_500_000_000);
        const work = fs.mkdtempSync(path.join(root, '.install-'));
        const cache = path.join(work, '.cache');
        let finished = false;
        const active = () => !finished && !signal.aborted;
        let busy = false;
        report({ phase: 'downloading', sentence: 'Downloading OpenClaw.' });
        const meter = setInterval(async () => {
            if (busy || !active()) return;
            busy = true;
            const mb = Math.floor(await directorySize(path.join(cache, '_cacache', 'content-v2')) / 1_000_000);
            busy = false;
            if (active() && mb) report({ phase: 'downloading', sentence: `Downloaded ${mb} MB of OpenClaw.` });
        }, 750);
        try {
            await installLockedPackages(context, work, cache, {
                lockfile, packageJson, registry: 'https://registry.npmjs.org/',
            }, signal);
            finished = true;
            report({ phase: 'checking', sentence: 'Checking OpenClaw.' });
            // These are the same locked bindings, signed alongside the bundled Node.
            for (const name of ['fs-safe', 'proc-safe']) {
                const file = name + '-native.node';
                const from = path.join(path.dirname(npmLock), 'openclaw-native', file);
                const to = path.join(work, 'node_modules', '@openclaw', name + '-darwin-arm64', file);
                if (!fs.existsSync(from) || !fs.existsSync(to)) throw new InstallError(SENTENCES.checksum);
                fs.copyFileSync(from, to);
            }
            const check = await runProgram(context.nodePath, [path.join(work, entry), '--version'], {
                cwd: work, env: childEnv(context, { HOME: path.join(work, '.home') }), signal, timeoutMs: 60_000,
            });
            if (check.code !== 0 || !check.stdout.includes('OpenClaw ' + version)) {
                throw new InstallError('OpenClaw couldn’t start on this Mac. Try again.');
            }
            signal.throwIfAborted();
            removeTree(cache);
            removeTree(path.join(work, '.home'));
            publishRuntime(work, live);
        } finally {
            finished = true;
            clearInterval(meter);
            removeTree(work);
        }
    }
    signal.throwIfAborted();
    if (fs.lstatSync(program, { throwIfNoEntry: false })?.isSymbolicLink() && !fs.existsSync(program)) {
        fs.unlinkSync(program);
    }
    if (!fs.existsSync(program)) fs.symlinkSync(path.join(live, entry), program);
    await context.options.onChanged?.();
}

/** Like OpenClaw's browser handoff, keep the one-use URL out of argv, logs and the clipboard. */
export function dashboardUrl(output: string, port: number) {
    const fail = new InstallError('Couldn’t open OpenClaw setup. Try again.');
    let url: URL;
    try {
        const data = JSON.parse(output) as { ok?: boolean; browserUrl: string; tokenIncluded?: boolean };
        url = new URL(data.browserUrl);
        if (data.ok !== true || data.tokenIncluded !== false || url.protocol !== 'http:' || url.username || url.password ||
            !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || Number(url.port) !== port) throw fail;
    } catch {
        throw fail;
    }
    return url;
}

export function setupUrl(output: string, port: number) {
    const url = dashboardUrl(output, port);
    url.pathname = '/settings/model-providers';
    url.searchParams.set('connect', '1');
    return url;
}

export async function openSetup(context: Context, url: URL, signal: AbortSignal) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'or3-setup-'));
    const file = path.join(folder, 'setup.html');
    const clean = () => { try { removeTree(folder); } catch { /* Already removed or unavailable. */ } };
    try {
        writeFileAtomic(file, `<!doctype html><meta name="referrer" content="no-referrer"><script>location.replace(${JSON.stringify(url.href).replaceAll('<', '\\u003c')})</script>`);
        const result = await runProgram('/usr/bin/open', [file], {
            cwd: context.homeDir, env: childEnv(context), signal, timeoutMs: 15_000,
        });
        if (result.code !== 0) throw new InstallError('Couldn’t open your browser. Try again.');
    } catch (error) {
        clean();
        throw error;
    }
    const timer = setTimeout(() => {
        process.off('exit', clean);
        clean();
    }, 30_000);
    timer.unref();
    process.once('exit', clean);
}
