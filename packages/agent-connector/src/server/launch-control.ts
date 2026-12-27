import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LoopbackConnectorServer } from './loopback-server.ts';

// The CLI uses the private data directory as its cwd to fit Unix socket path limits.
const socketPath = 'open.sock';
const noBrowser = 'Could not open OR3 Chat. Use open --print-url from a private terminal.';
type Launch = ReturnType<LoopbackConnectorServer['issueLaunch']>;
export class LaunchControl {
    #files = new Map<string, { path: string; timer: NodeJS.Timeout }>();
    #dir: string;
    #socket = createServer((socket) => {
        socket.setTimeout(3000, () => socket.destroy());
        socket.on('error', () => socket.destroy());
        socket.once('data', (data) => {
            try {
                const command = data.toString('utf8').trim();
                if (command !== 'open' && command !== 'print') return socket.destroy();
                // Whoever asked hears whether a browser opened. Some openers stay with the browser, so don't wait for long.
                const wait = setTimeout(() => socket.end('opened\n'), 1500);
                const url = this.open(this.#issue!(), command === 'print', (opened) => {
                    clearTimeout(wait);
                    socket.end(opened ? 'opened\n' : 'unopened\n');
                });
                if (url) {
                    clearTimeout(wait);
                    socket.end(url + '\n');
                }
            } catch {
                socket.destroy();
            }
        });
    });
    #issue?: () => Launch;
    constructor(dir: string) {
        this.#dir = dir;
    }
    async listen(issue: () => Launch) {
        this.#issue = issue;
        const stale = lstatSync(socketPath, { throwIfNoEntry: false });
        if (stale) {
            if (!stale.isSocket()) throw Error('unsafe_socket');
            unlinkSync(socketPath);
        }
        for (const name of readdirSync(this.#dir))
            if (/^launch-[a-f0-9-]{36}\.html$/.test(name)) unlinkSync(join(this.#dir, name));
        await new Promise<void>((resolve, reject) => {
            this.#socket.once('error', reject);
            this.#socket.listen(socketPath, () => {
                this.#socket.off('error', reject);
                resolve();
            });
        });
        chmodSync(socketPath, 0o600);
    }
    open(launch: Launch, print: boolean, done = (opened: boolean) => { if (!opened) console.error(noBrowser); }) {
        if (print) return launch.launchUrl;
        const path = join(this.#dir, 'launch-' + randomUUID() + '.html');
        writeFileSync(
            path,
            '<!doctype html><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=' +
                launch.launchUrl +
                '">',
            { flag: 'wx', mode: 0o600 },
        );
        const timer = setTimeout(() => this.remove(launch.launchNonce), 120_000);
        timer.unref();
        this.#files.set(launch.launchNonce, { path, timer });
        const opener = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
        const child = spawn(opener, [pathToFileURL(path).href], { stdio: 'ignore', shell: false });
        child.on('error', () => done(false));
        child.on('exit', (code) => done(!code));
        child.unref();
    }
    remove(nonce: string) {
        const file = this.#files.get(nonce);
        if (!file) return;
        clearTimeout(file.timer);
        this.#files.delete(nonce);
        try {
            unlinkSync(file.path);
        } catch {
            /* The nonce is already invalid. */
        }
    }
    async close() {
        for (const nonce of this.#files.keys()) this.remove(nonce);
        if (this.#socket.listening) await new Promise<void>((resolve) => this.#socket.close(() => resolve()));
    }
}
export async function requestOpen(print: boolean) {
    const stat = lstatSync(socketPath);
    if (!stat.isSocket() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw Error('unsafe_socket');
    const response = await new Promise<string>((resolve, reject) => {
        const socket = connect(socketPath, () => socket.write(print ? 'print\n' : 'open\n'));
        let data = '';
        socket.setTimeout(4000, () => socket.destroy(Error('open_timeout')));
        socket.on('error', reject);
        socket.on('data', (chunk) => {
            data += chunk;
        });
        socket.on('end', () => resolve(data.trim()));
    });
    if (print && /^http:\/\/127\.0\.0\.1:3000\/chat#or3-agent=\d+\.[\w-]+$/.test(response)) console.log(response);
    else if (response === 'unopened') {
        console.error(noBrowser);
        process.exitCode = 1;
    } else if (response !== 'opened') throw Error('open_failed');
}
/** Call it from the data directory, like `requestOpen`. */
export function isRunning() {
    return new Promise<boolean>((resolve) => {
        const socket = connect(socketPath, () => { socket.destroy(); resolve(true); });
        socket.on('error', () => resolve(false));
    });
}
