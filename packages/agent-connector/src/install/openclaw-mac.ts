/** Install the official notarized app for this user. Never replace an existing copy. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { InstallError, type InstallReport } from '../../../agent-link/src/contract/index.ts';
import { childEnv, requireFreeSpace, SENTENCES, type Context } from './shared.ts';
import { runProgram } from './process.ts';

export const OPENCLAW_DMG = {
    url: 'https://github.com/openclaw/openclaw/releases/download/v2026.12.22/OpenClaw-2026.12.22-arm64.dmg',
    sha256: 'd2a210721b9a29f59bec8c4749d5b6e655c0e9312014826ea14d56190c3bd4bb',
    bytes: 236159454,
};

export const OPENCLAW_REQUIREMENT = 'anchor apple generic and identifier "ai.openclaw.mac" and certificate leaf[subject.OU] = "FWJYW4S8P8"';
type Report = (status: InstallReport) => void;

export function openClawApp(home: string): string | undefined {
    return [path.join(home, 'Applications/OpenClaw.app'), '/Applications/OpenClaw.app']
        .find(file => fs.lstatSync(file, { throwIfNoEntry: false }));
}

export async function saveImage(body: AsyncIterable<Uint8Array>, file: string, report: Report,
    signal: AbortSignal, expected = OPENCLAW_DMG) {
    const hash = createHash('sha256');
    let received = 0;
    let last = -1;
    async function* chunks() {
        for await (const chunk of body) {
            received += chunk.length;
            if (received > expected.bytes) throw new InstallError(SENTENCES.checksum);
            hash.update(chunk);
            const percent = Math.floor(100 * received / expected.bytes);
            if (percent !== last) {
                last = percent;
                report({ phase: 'downloading', sentence: `Downloading OpenClaw ${percent}%`, progress: percent / 100 });
            }
            yield chunk;
        }
    }
    await pipeline(chunks(), fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    if (received !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new InstallError(SENTENCES.checksum);
}

export async function installMacApp(context: Context, report: Report, signal: AbortSignal, run = runProgram) {
    const { homeDir, agentsDir } = context;
    const settings = { cwd: homeDir, env: childEnv(context), timeoutMs: 180_000 };
    const checked = async (cmd: string, args: string[], message: string, cancellable = true) => {
        const result = await run(cmd, args, { ...settings, signal: cancellable ? signal : undefined });
        if (result.code !== 0) throw new InstallError(message);
    };
    const verify = async (app: string) => {
        report({ phase: 'checking', sentence: 'Verifying OpenClaw.' });
        await checked('/usr/bin/codesign', ['--verify', '--strict', '-R=' + OPENCLAW_REQUIREMENT, app],
            'Couldn’t verify the OpenClaw app. Download a new copy from OpenClaw.');
        await checked('/usr/sbin/spctl', ['--assess', '--type', 'execute', app],
            'macOS couldn’t verify OpenClaw. Check your connection and try again.');
    };

    let app = openClawApp(homeDir);
    if (app) {
        await verify(app);
    } else {
        requireFreeSpace(context, OPENCLAW_DMG.bytes + 1_200_000_000);
        const apps = path.join(homeDir, 'Applications');
        fs.mkdirSync(apps, { recursive: true });
        const work = fs.mkdtempSync(path.join(apps, '.or3-openclaw-'));
        const image = path.join(work, 'OpenClaw.dmg');
        const mount = path.join(work, 'volume');
        const copy = path.join(work, 'OpenClaw.app');
        try {
            report({ phase: 'downloading', sentence: 'Downloading OpenClaw.', progress: 0 });
            const transfer = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]);
            const response = await fetch(OPENCLAW_DMG.url, { signal: transfer });
            if (!response.ok || !response.body) throw new InstallError(SENTENCES.network);
            await saveImage(response.body, image, report, transfer);
            report({ phase: 'installing', sentence: 'Installing OpenClaw.' });
            fs.mkdirSync(mount);
            // Let attach finish even on cancel so we always know when to detach.
            signal.throwIfAborted();
            await checked('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, image],
                'Couldn’t open the OpenClaw download. Try again.', false);
            try {
                await checked('/usr/bin/ditto', [path.join(mount, 'OpenClaw.app'), copy], 'Couldn’t copy OpenClaw to Applications.');
            } finally {
                await checked('/usr/bin/hdiutil', ['detach', mount], 'Eject the OpenClaw disk image and try again.', false);
            }
            await verify(copy);
            signal.throwIfAborted();
            if (openClawApp(homeDir)) throw new InstallError(SENTENCES.changed);
            app = path.join(apps, 'OpenClaw.app');
            fs.renameSync(copy, app);
        } finally {
            // Never recursively remove a mounted volume.
            await fs.promises.rm(copy, { recursive: true, force: true });
            await fs.promises.rm(image, { force: true });
            // Leave a busy disk image mounted rather than obscuring the detach error.
            if (fs.existsSync(mount)) await fs.promises.rmdir(mount).catch(() => {});
            await fs.promises.rmdir(work).catch(() => {});
        }
    }
    signal.throwIfAborted();
    const cli = path.join(app, 'Contents/Resources/runtime/lib/node_modules/openclaw/openclaw.mjs');
    if (!fs.existsSync(cli)) {
        throw new InstallError('This copy of OpenClaw is missing its command-line tool. Update OpenClaw and try again.');
    }
    // OR3's search path only. An existing system command always wins.
    const bin = path.join(agentsDir, 'openclaw', 'bin');
    fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
    const link = path.join(bin, 'openclaw');
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && fs.readlinkSync(link) !== cli) fs.unlinkSync(link);
    if (!fs.existsSync(link)) fs.symlinkSync(cli, link);
    return app;
}
